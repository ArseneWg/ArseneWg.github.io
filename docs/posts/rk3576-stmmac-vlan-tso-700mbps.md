---
title: 一次被误判为“小核性能不够”的千兆掉速破案：RK3576 + Linux 6.1 stmmac VLAN/Bridge TSO 断链复盘
description: 记录一次 RK3576（Linux 6.1）单口 Trunk VLAN + Linux Bridge 场景下，小核千兆发包卡在 700Mbps 的完整排错过程，从标准 EVB 实测反证一路追到 stmmac 缺失 vlan_features 与 DWMAC 5.10a VLAN TSO 硬件避坑补丁。
---

# 一次被误判为“小核性能不够”的千兆掉速破案：RK3576 + Linux 6.1 `stmmac` VLAN/Bridge TSO 断链复盘

> **先给结论**：在 RK3576（Linux 6.1）上，将千兆网卡中断绑定到 Cortex-A53 小核时，`iperf3` 收包可达 900Mbps、发包却卡在 700Mbps（4 流甚至跌至 563Mbps），改绑到大核则恢复 900Mbps。这**不是小核性能限制**，而是 **Linux 6.1 `stmmac` 驱动未配置 `ndev->vlan_features`**，导致 `br0 -> eth0.200 -> eth0` 路径上 VLAN 子口与网桥的 `TX Checksum`、`SG`、`TSO`、`GSO` 级联失效，发包被迫承受“**40 倍软件切碎包 + CPU 逐字节软算校验和 + 每秒 7 万次过网桥**”的三重开销。合入对标 Linux 上游 `net: stmmac: Enable TSO on VLANs` 的补丁（并规避 DWMAC 5.10a 硬件分片丢 VLAN Tag 的坑）后，中断留在小核也能轻松跑满千兆。

## 问题现象与极具迷惑性的第一直觉

在一台基于 RK3576（4×Cortex-A53 小核 `cpu0~3` + 4×Cortex-A72 大核 `cpu4~7`，Linux 6.1）的嵌入式网关设备上，测试千兆以太网吞吐时观察到一个非常明显的现象：

```bash
# 将 GMAC0 网卡中断固定到小核 cpu2，并将大小核与 DDR 全部锁到 performance
echo 2 > /proc/irq/<IRQ>/smp_affinity_list
echo performance > /sys/devices/system/cpu/cpufreq/policy0/scaling_governor
echo performance > /sys/devices/system/cpu/cpufreq/policy4/scaling_governor
echo performance > /sys/devices/platform/dmc/devfreq/dmc/governor
```

测速结果呈现出明显的**方向不对称**与**大小核差异**：

- **中断绑在小核 `cpu2`**：
  - `PC -> RK3576`（板端 RX）：可达 **900 Mbps**
  - `RK3576 -> PC`（板端 TX）：最高仅 **700 Mbps**（哪怕 CPU 与 DMC 全部 `performance` 满频也上不去）
- **中断改绑到大核（`cpu4~7`）**：
  - 双向均可达到 **900+ Mbps**

看到这里，绝大多数工程师（包括一开始还没拿真机实测时的我）都会产生一个很自然的第一直觉：RK3576 的小核是顺序执行 Cortex-A53（512KB 共享 L2），大核是乱序执行 Cortex-A72（1MB 共享 L2），单核算力相差 2 倍多，GMAC 又是单硬件队列 + 单中断，难道千兆发包真的把单颗 A53 小核吃满了？

**但工程排错最忌讳靠直觉定案——先拿一块干净的 RK3576 开发板测个基线再说。**

## 基线反证：RK3576 单颗 A53 小核跑千兆到底吃多少 CPU

找来一块 RK3576 标准 EVB（`eth1` 直连千兆 PHY，`dma-coherent` 与硬件 TSO 均正常开启，无网桥/VLAN），先停掉 `irqbalance` 防止中断漂移，用千兆对端跑 10 组对照实验，并同步采样 `/proc/stat` 每核精确 `us / sy / hi / si` 以及 `/proc/net/snmp` 的 TCP 重传增量：

| 用例 | 中断绑定核 | 调频策略 | 方向 | `iperf` 进程绑定 | 实测带宽 | TCP 重传 | 中断核 CPU 占用（5s 采样） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 大核基线 RX | 大核 `cpu4` | `performance` | RX（收） | 不绑 | `932 Mbps` | `0` | `cpu4: 9.2% (si=6.6%)` |
| 大核基线 TX | 大核 `cpu4` | `performance` | TX（发） | 不绑 | `939 Mbps` | `0` | `cpu4: 7.0% (si=6.5%)` |
| 小核基线 RX | 小核 `cpu2` | `performance` | RX（收） | 不绑 | `931 Mbps` | `0` | `cpu2: 7.4% (si=6.4%)` |
| 小核基线 TX | 小核 `cpu2` | `performance` | TX（发） | 不绑 | **`940 Mbps`** | `0` | **`cpu2: 9.5% (si=8.8%)`** |
| 小核同核抢占 TX | 小核 `cpu2` | `performance` | TX（发） | `taskset -c 2` | **`940 Mbps`** | `79` | **`cpu2: 16.7% (s=4.0%, si=12.4%)`** |
| 小核同簇错核 TX | 小核 `cpu2` | `performance` | TX（发） | `taskset -c 3` | `940 Mbps` | `0` | `cpu2: 8.7% (si=8.5%)` |
| 小核跨簇大核 TX | 小核 `cpu2` | `performance` | TX（发） | `taskset -c 4` | `940 Mbps` | `0` | `cpu2: 8.5% (si=8.3%)` |
| 小核 4 流并行 TX | 小核 `cpu2` | `performance` | TX（发） | `-P 4` | **`945 Mbps`** | `0` | **`cpu2: 11.8% (si=11.0%)`** |
| 小核同核抢占 RX | 小核 `cpu2` | `performance` | RX（收） | `taskset -c 2` | `941 Mbps` | `0` | `cpu2: 34.4% (s=9.6%, si=23.7%)` |
| 小核默认调频 TX | 小核 `cpu2` | `schedutil + dmc_ondemand` | TX（发） | 不绑 | **`938 Mbps`** | `0` | `cpu2: 19.1% (si=18.2%)`（1.416GHz / DDR 528MHz） |

这组真机实测结果非常震撼，**直接推翻了“A53 小核硬件性能上限 700Mbps”的假设**：

- 在干净的 RK3576 上，单颗 A53 小核扛千兆 TX（940 Mbps）**只占用 9.5% CPU**；
- 即使故意把 `iperf` 压测进程和网卡中断**挤在同一个小核 `cpu2`** 上，TX 依然跑满 **940 Mbps**，`cpu2` 总占用也只有 **16.7%**；
- 哪怕不锁 `performance`，保持默认 `schedutil`（小核 1.416GHz + DDR 528MHz），照样跑 **938 Mbps**。

也就是说，**RK3576 小核跑千兆本就有 5~10 倍的性能余量**。问题板端同样是 RK3576，却在 700Mbps 就撞墙，必然存在某个软件栈或配置异常，把 `cpu2` 的单 Mbps CPU 开销硬生生放大了近 **10 倍**！

## 多流不升反降：精准锁定“单包软件开销暴增”

接着回到问题板端（中断固定在 `cpu2`，压测前背景业务使 `cpu2` 约有 20% 基础负载），用 `taskset` 分别将 `iperf3` 绑到不同核心，并对比单流与 4 流（`-P 4`）：

| 测试命令（中断均在 `cpu2`） | 吞吐量 | `Retr`（重传） | 关键推论 |
| --- | --- | --- | --- |
| `taskset -c 4 iperf3 -c <PC>`（大核单流） | `706 ~ 767 Mbps` | `0` | 0 重传，彻底排除物理层误码、RGMII Delay 或链路丢包 |
| `taskset -c 3 iperf3 -P 4 -c <PC>`（小核 4 流） | `568 Mbps` | `0` | 与下一行大核成绩几乎一致 |
| `taskset -c 4 iperf3 -P 4 -c <PC>`（大核 4 流） | `563 Mbps` | `0` | `iperf3` 换到 2.3 倍算力的大核零提升 → 排除用户态进程瓶颈 |
| `taskset -c 2 iperf3 -P 4 -c <PC>`（同中断核 4 流） | `502 Mbps` | `0` | 挤占 `cpu2` 立刻再掉 66M → 实锤瓶颈就是 `cpu2` 本身 100% 打满 |

**最核心的突破口在于：`iperf3 -P 4` 反而比单流更慢（`706~767 Mbps -> 563 Mbps`）！**

如果是单流 TCP 窗口或 TSQ 限流问题，开 `-P 4` 多流通常会提速；**开多流反而大幅掉速，是“单包固定开销（per-packet cost）过高”的典型铁证**——4 流下每条流的 `Cwnd` 从单流的 `863 KB` 降到 `270 ~ 325 KB`，发包更碎、返回 ACK 无法合并，单位带宽对应的包数和软中断次数上升，把已经见顶的 `cpu2` 更快打穿。

> **实用小贴士（嵌入式板端无 `mpstat` 时如何精查每核 `%si`）**
>
> 很多 Buildroot/BusyBox 镜像没有 `mpstat`，而部分 `procps-ng` 的 `top` 默认进度条模式会把 `sy / hi / si` 混成同一个数字。压测时可以用下面这条零依赖、兼容 `sh/bash` 的 `/proc/stat` 采样命令，直接拆出 8 核各自的 `us / sy / hi / si / id`：
>
> ```bash
> cat /proc/stat > /tmp/s1; sleep 3
> awk 'NR==FNR{if(/^cpu[0-9]/)for(i=2;i<=8;i++)a[$1,i]=$i;next}
> /^cpu[0-9]/{t=0;for(i=2;i<=8;i++){d[i]=$i-a[$1,i];t+=d[i]}if(t==0)t=1;
> printf "%-5s us=%4.1f%% sy=%4.1f%% hi=%4.1f%% si=%4.1f%% id=%5.1f%%\n",
> $1,100*(d[2]+d[3])/t,100*d[4]/t,100*d[7]/t,100*d[8]/t,100*d[5]/t}' /tmp/s1 /proc/stat
> rm -f /tmp/s1
> ```

## 一枪命中：逐层排查揪出 `br0` 与 VLAN 子口卸载全灭

什么会让同一颗 RK3576 小核的 TX 单包开销比标准 EVB 暴增 10 倍，同时 RX 还能正常跑 900Mbps？范围迅速收敛到 3 个方向：`dma-coherent` 缺失、网桥防火墙/Netfilter 过重、或者 **TX 硬件卸载（TSO / TX Checksum）实际未生效**。

在问题板端执行一组静态核查命令，答案瞬间浮出水面：

```bash
# 1. 核查 GMAC0 的 dma-coherent（存在，排除 CCI 缺失）
ls -l /proc/device-tree/ethernet@2a220000/dma-coherent

# 2. 核查 br_netfilter 与 iptables 规则（未加载 br_netfilter，iptables 仅 7 行，排除防火墙）
sysctl net.bridge.bridge-nf-call-iptables 2>/dev/null
iptables-save 2>/dev/null | wc -l

# 3. 核查物理口 eth0 与业务出口 br0 的硬件卸载状态
ethtool -k eth0 | grep -E "tcp-segmentation|tx-checksumming|rx-checksumming|generic-"
ethtool -k br0  | grep -E "tcp-segmentation|tx-checksumming|rx-checksumming|generic-"
```

关键输出如下：

```text
# eth0（物理网卡）：硬件卸载全开
rx-checksumming: on
tx-checksumming: on
tcp-segmentation-offload: on
        tx-tcp-segmentation: on
generic-segmentation-offload: on
generic-receive-offload: on

# br0（LAN 业务 IP 所在网桥）：TSO 与 GSO 全部被强制关闭！
rx-checksumming: off [fixed]
tx-checksumming: on
tcp-segmentation-offload: off
        tx-tcp-segmentation: off [requested on]
generic-segmentation-offload: off [requested on]
generic-receive-offload: on
```

尝试手动打开 `br0` 的 `sg / gso / tso`，内核直接拒绝：

```text
# ethtool -K br0 sg on gso on tso on
Actual changes:
tx-scatter-gather: off [requested on]
tx-generic-segmentation: off [requested on]
tx-tcp-segmentation: off [requested on]
Could not change any device features
```

再核对 `ip link show master br0` 与 `ifconfig -a`，设备的完整网络拓扑立刻清晰了——这是一套典型的 **Router-on-a-Stick（单口 Trunk 双 VLAN 复用 + 有线/无线二层桥接）** 架构：

![RK3576 单口 Trunk VLAN + Bridge 拓扑与 stmmac TSO 断链图](/images/rk3576-vlan-bridge-tso-topology.svg)

同时，从 `ifconfig -a` 的发包统计里直接算出了铁证：

- `br0`：`TX bytes = 3,482,947,283` / `TX packets = 2,304,809` = **`1,511.2 字节/包`**
- `eth0.200`（VLAN LAN 子口）：均值同样 **`1,511.2 字节/包`**
- `eth0`（物理口）：均值同样 **`1,511.2 字节/包`**

3.2 GiB 的压测流量里**连 1 个 TSO/GSO 大包都没有**！再看 VLAN 子口 `eth0.200` 自身的 `ethtool -k` 输出，彻底实锤：

```text
# ethtool -k eth0.200 | grep -E "scatter|segmentation|checksum"
tx-checksumming: off
        tx-checksum-ip-generic: off [requested on]
scatter-gather: off
        tx-scatter-gather: off [requested on]
tcp-segmentation-offload: off
        tx-tcp-segmentation: off [requested on]
        tx-tcp6-segmentation: off [requested on]
generic-segmentation-offload: off [requested on]
```

不仅 `TSO`、`GSO`、`SG` 全灭，**连硬件 `TX Checksum` 在 VLAN 子口上也被剥掉了！**

## 一个很有意思的对照实验：拆掉 `br0` 为什么就能跑到 900Mbps

在等待内核编译期间，顺手还做了一个对照实验——保持中断仍在小核 `cpu2`，把 VLAN 子口临时从 `br0` 中移出，直接把测试 IP 配到 VLAN 子口上：

```bash
echo 2 > /proc/irq/<IRQ>/smp_affinity_list
ip link set eth0.200 nomaster
ip addr del 192.168.10.2/24 dev br0
ip addr add 192.168.10.2/24 dev eth0.200
```

结果在**中断仍绑小核 `cpu2`** 的情况下，双向速度立刻升到了 **900 Mbps**！

这个现象很容易让人误以为“加了一层 `br0` 网桥，小核就搞不定千兆了”。但把账算清楚后，结论恰恰相反：

- 拆掉 `br0` 后，未打补丁的 `eth0.200` **依然没有 TSO、也没有硬件 TX Checksum**，小核硬扛着每秒 7 万个 1500B 碎包 + 软件算校验和，依然压线跑出了双向 900Mbps——这本身已经再次证明小核并不弱；
- 真正的账本好比**把 64 吨大卡车（TSO）拆成了 40 趟小三轮（1500B 碎包）**，还把过磅改成了人工手算（软件 Checksum）：
  - **去掉 `br0`**：少了一道收费站，小核拉 7 万趟小三轮刚好压线跑进 900Mbps（此时 CPU 占用已经非常高）；
  - **保留 `br0`**：每秒 7 万趟小三轮叠加过网桥 FDB 查表与转发，把小核最后一点余量压垮，速度掉到 700Mbps；
  - **恢复硬件 TSO 后**：即使保留 `br0`，每秒过网桥的包数从 **~70,000 次骤降 40 倍到 ~1,800 次**，软件 Checksum 归零，带着 `br0` 在小核上也能轻松满速，且 CPU 占用比“拆掉 `br0` 裸跑”低得多。

## 内核源码级根因溯源

沿着 `eth0 -> eth0.200 -> br0` 翻看 Linux 6.1 内核源码，4 个环节严丝合缝地扣成了一条完整因果链：

### 源头：`stmmac_dvr_probe()` 漏配 `ndev->vlan_features`

在 `drivers/net/ethernet/stmicro/stmmac/stmmac_main.c` 的初始化流程中：

```c
ndev->hw_features = NETIF_F_SG | NETIF_F_IP_CSUM | NETIF_F_IPV6_CSUM |
                    NETIF_F_RXCSUM;
if ((priv->plat->tso_en) && (priv->dma_cap.tsoen)) {
    ndev->hw_features |= NETIF_F_TSO | NETIF_F_TSO6;
    if (priv->plat->has_gmac4)
        ndev->hw_features |= NETIF_F_GSO_UDP_L4;
    priv->tso = true;
}
...
ndev->features |= ndev->hw_features | NETIF_F_HIGHDMA;
```

驱动正确开启了物理口 `eth0` 的 `SG`、`IP_CSUM`、`IPV6_CSUM`、`TSO`、`TSO6`，但**全程没有赋值给 `ndev->vlan_features`**，导致 `eth0->vlan_features == 0`。

### VLAN 子口 TX 卸载清零，而 RX 幸免

在 `net/8021q/vlan_dev.c` 的 `vlan_dev_fix_features()` 中：

```c
lower_features = netdev_intersect_features((real_dev->vlan_features |
                                            NETIF_F_RXCSUM),
                                           real_dev->features);

if (lower_features & (NETIF_F_IP_CSUM | NETIF_F_IPV6_CSUM))
    lower_features |= NETIF_F_HW_CSUM;
features = netdev_intersect_features(features, lower_features);
features |= old_features & (NETIF_F_SOFT_FEATURES | NETIF_F_GSO_SOFTWARE);
```

注意这两处细节：

- **TX 方向**：由于 `real_dev->vlan_features == 0`，`lower_features` 既没有 `NETIF_F_SG`，也没有 `IP_CSUM / IPV6_CSUM` 和 `TSO`，VLAN 子口 `eth0.200` 丢失全部 TX 卸载能力；
- **RX 方向**：代码里硬编码并入了 `NETIF_F_RXCSUM`，且 `GRO` 不依赖 `SG`——**这完美解释了为什么小核 `cpu2` 上 RX 依然能轻松跑满 900Mbps，唯独 TX 掉到 700Mbps！**

### 网桥 `br0` 被连坐丢掉 `SG`，触发内核强杀 `TSO` 与 `GSO`

在 `net/bridge/br_if.c` 的 `br_features_recompute()` 中：

```c
mask = features;
features &= ~NETIF_F_ONE_FOR_ALL;   /* 先清空 SG / TSO 等位 */

list_for_each_entry(p, &br->port_list, list) {
    features = netdev_increment_features(features, p->dev->features, mask);
}
```

`br0` 下挂的是 `eth0.200` 与无线 AP 接口 `wlan0 / wlan1`——无线口本身无 `SG`，有线口 `eth0.200` 又被 `stmmac` 剥掉了 `SG`，导致重算后 `br0` 的 `NETIF_F_SG == 0`。

紧接着 `net/core/dev.c` 的 `netdev_fix_features()` 执行依赖检查：

```c
/* TSO requires that SG is present as well. */
if ((features & NETIF_F_ALL_TSO) && !(features & NETIF_F_SG))
    features &= ~NETIF_F_ALL_TSO;

/* Software GSO depends on SG. */
if ((features & NETIF_F_GSO) && !(features & NETIF_F_SG))
    features &= ~NETIF_F_GSO;
```

内核强行清掉 `br0` 的 `NETIF_F_ALL_TSO` 和 `NETIF_F_GSO`，于是我们在 `ethtool -k br0` 里看到了最醒目的那两行 `off [requested on]`，且用户态 `ethtool -K br0` 怎么开都改不动。

## 上游修复补丁与 DWMAC 5.10a 硬件避坑

定位到这里，**千万不要顺手只加一行 `ndev->vlan_features |= ndev->features;` 就直接编译收工！** 那样会踩进一个致命硬件坑。

### 关键避坑：Synopsys DWMAC 5.10a 的硬件 VLAN 插入 + TSO 缺陷

查看开机日志可知 RK3576 GMAC 核心为 **DWMAC CORE 5.10a（`Synopsys ID: 0x51`）**。Linux 上游社区（补丁 **`net: stmmac: Enable TSO on VLANs`**，作者 Furong Xu）已明确记录该 IP 核心（涵盖 DWMAC 5.10a / 5.20a 及 DWXGMAC 3.20a）的硬件限制：

- 当帧携带硬件加速 VLAN Tag（`skb_vlan_tag_present(skb)`），且驱动依赖 DMA 描述符硬件插入 VLAN Tag（`stmmac_vlan_insert()`）同时做硬件 TSO 拆包时；
- **TSO 引擎拆出的第 1 个分片带有 VLAN Tag，但第 2 ~ N 个分片全部丢失 VLAN Tag！**
- 发往 Trunk 口的后续分片因缺少 802.1Q Tag，会被对端 Switch 直接丢弃或误判归属，导致 VLAN 通信异常。

### 完整最小修复补丁（对标上游）

标准做法是两处联动修改 `drivers/net/ethernet/stmicro/stmmac/stmmac_main.c`：

```diff
--- a/drivers/net/ethernet/stmicro/stmmac/stmmac_main.c
+++ b/drivers/net/ethernet/stmicro/stmmac/stmmac_main.c
@@ -4190,6 +4190,17 @@ static netdev_tx_t stmmac_tso_xmit(struct sk_buff *skb, struct net_device *dev)
 	tx_q = &priv->dma_conf.tx_queue[queue];
 	first_tx = tx_q->cur_tx;
 
+	/* Push hardware-accelerated VLAN tag into skb header so DWMAC TSO
+	 * copies the VLAN tag into every segmented frame (2nd..Nth segments).
+	 */
+	if (skb_vlan_tag_present(skb)) {
+		skb = __vlan_hwaccel_push_inside(skb);
+		if (unlikely(!skb)) {
+			priv->dev->stats.tx_dropped++;
+			return NETDEV_TX_OK;
+		}
+	}
+
 	/* Compute header lengths */
 	if (skb_shinfo(skb)->gso_type & SKB_GSO_UDP_L4) {
 		proto_hdr_len = skb_transport_offset(skb) + sizeof(struct udphdr);
@@ -7339,6 +7350,7 @@ int stmmac_dvr_probe(struct device *device,
 	}
 
 	ndev->features |= ndev->hw_features | NETIF_F_HIGHDMA;
+	ndev->vlan_features |= ndev->features;
 	ndev->watchdog_timeo = msecs_to_jiffies(watchdog);
 #ifdef STMMAC_VLAN_TAG_USED
 	/* Both mac100 and gmac support receive VLAN tag detection */
```

> 注：不同 6.1 子版本中丢包统计字段略有差异（较老 6.1 为 `priv->dev->stats.tx_dropped++`，较新 6.1 合并为 `priv->xstats.tx_dropped++`），按各自源码上下文匹配即可。

这两处修改的精妙之处在于：

1. **`ndev->vlan_features |= ndev->features;` 紧贴 `#ifdef STMMAC_VLAN_TAG_USED` 之前**：只继承 `SG`、`IP_CSUM`、`IPV6_CSUM`、`TSO`、`TSO6`、`GSO_UDP_L4`、`HIGHDMA`，不把 `NETIF_F_HW_VLAN_*` 混入 `vlan_features`，避免触发 `vlan_dev_init()` 的 Q-in-Q 警告；
2. **`stmmac_tso_xmit()` 入口调用 `__vlan_hwaccel_push_inside(skb)`**：在计算 `proto_hdr_len` 之前将 4 字节 802.1Q 头直接写入 `skb->data` 并清掉 `vlan_present`——后续 `skb_tcp_all_headers(skb)` 自动计入这 4 字节，`stmmac_vlan_insert()` 自动返回 `false` 不再走硬件插 Tag，DWMAC 5.10a 的 TSO 引擎会把完整的 `Eth + 802.1Q VLAN + IP + TCP` 头部原样复制到每一个分片；
3. **桥接无线口依然完全兼容**：因为 `NETIF_F_SG` 和 `NETIF_F_ALL_TSO` 属于 `NETIF_F_ONE_FOR_ALL`，只要 `eth0.200` 恢复了 `SG + TSO + CSUM`，即使 `br0` 下还挂着不支持 `SG` 的 `wlan0 / wlan1`，`br0` 也会自动恢复 `SG / TSO / GSO`；发往无线口的大包会由内核在无线接口发送前自动做软件分段，互不影响。

### 验证结果

合入补丁并烧录验证后：

- `ethtool -k eth0.200` 与 `ethtool -k br0` 的 `tx-checksumming`、`scatter-gather`、`tcp-segmentation-offload`、`generic-segmentation-offload` 全部自动变为 `on`；
- 压测期间 `ethtool -S eth0` 中的 `tx_tso_frames` 显著增长，证明硬件 VLAN TSO 真正生效；
- 保持 `br0` + `eth0.200` 拓扑不变、网卡中断仍固定在小核 `cpu2`，`iperf3` 单流与多流双向均恢复 **900+ Mbps 满速**，小核 CPU 占用大幅下降。

## 排错方法论沉淀

回顾这次从“怀疑小核性能极限”到“定位内核 VLAN 卸载断链”的全过程，有 4 条通用排查经验值得沉淀：

- **不要凭架构直觉给硬件判死刑，先建干净基线**：对比标准开发板实测，往往 10 分钟就能把“芯片算力极限”与“软件路径开销异常”一刀切开。
- **`iperf3 -P 4` 比单流更慢，优先怀疑单包开销暴增**：在 0 重传的前提下，多流反降通常指向软中断核被打满且单位带宽包数/协议栈开销异常放大（无 TSO、软件 Checksum、重 Netfilter 或无 DMA Coherent）。
- **多层虚拟设备（`br0` → `eth0.X` → `eth0`）必须逐层看 `ethtool -k`**：物理口显示 `on` 不代表上层虚拟出口生效；看到 `off [requested on]` 就说明被内核 `fix_features` 强行裁掉了，顺着下层设备一路查下去必有收获。
- **改驱动前先做上游考古**：看似一行 `ndev->vlan_features |= ndev->features;` 就能解决的问题，如果不回溯 Linux 上游 `net: stmmac: Enable TSO on VLANs`，很容易在 DWMAC 5.10a 上踩中“TSO 后续分片丢 VLAN Tag”的隐蔽硬件坑。
