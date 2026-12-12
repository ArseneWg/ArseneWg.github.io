---
title: RK3576 + Linux 6.1 千兆发包受限于 700Mbps 排查：stmmac 缺失 vlan_features 导致 VLAN/Bridge TSO 级联失效
description: 记录一次 RK3576（Linux 6.1）单口 Trunk VLAN + Linux Bridge 场景下，小核千兆发包停留在 700Mbps 的完整排查过程，从标准 EVB 基线对照到定位 stmmac 缺失 vlan_features 与 DWMAC 5.10a VLAN TSO 硬件限制修复。
---

# RK3576 + Linux 6.1 千兆发包受限于 700Mbps 排查：`stmmac` 缺失 `vlan_features` 导致 VLAN/Bridge TSO 级联失效

> **核心结论**：在 RK3576（Linux 6.1）平台上，将千兆网卡中断绑定到 Cortex-A53 小核时，`iperf3` 收包可达 900Mbps、发包停留在 700Mbps（4 流并发时进一步降至 563Mbps），改绑至 Cortex-A72 大核后双向恢复 900Mbps。经实测与源码排查确认，这并非小核性能瓶颈，而是 **Linux 6.1 `stmmac` 驱动未初始化 `ndev->vlan_features`**，导致 `br0 -> eth0.200 -> eth0` 路径上 VLAN 子接口与网桥的 `TX Checksum`、`SG`、`TSO`、`GSO` 级联失效。发包退化为 1500B 软件分段并叠加 CPU 软件校验和计算与高频网桥查表，使单核小核提前饱和。回溯 Linux 上游补丁 `net: stmmac: Enable TSO on VLANs`（同步处理 DWMAC 5.10a 硬件 VLAN 插入与 TSO 冲突限制）后，中断保留在小核即可稳定跑满千兆。

## 问题现象与初步判断

在一台基于 RK3576（4×Cortex-A53 小核 `cpu0~3` + 4×Cortex-A72 大核 `cpu4~7`，Linux 6.1）的嵌入式网关设备上测试千兆以太网吞吐时，固定网卡中断到小核并锁定全部频域为 `performance`：

```bash
# 固定 GMAC0 中断到小核 cpu2，并将大小核及 DDR 均设为 performance
echo 2 > /proc/irq/<IRQ>/smp_affinity_list
echo performance > /sys/devices/system/cpu/cpufreq/policy0/scaling_governor
echo performance > /sys/devices/system/cpu/cpufreq/policy4/scaling_governor
echo performance > /sys/devices/platform/dmc/devfreq/dmc/governor
```

实测吞吐表现出明显的方向不对称与大小核差异：

- **中断绑在小核 `cpu2`**：
  - `PC -> RK3576`（板端 RX）：可达 **900 Mbps**
  - `RK3576 -> PC`（板端 TX）：最高约 **700 Mbps**（锁定 CPU 与 DMC 满频后无改善）
- **中断改绑到大核（`cpu4~7`）**：
  - 双向均可稳定达到 **900+ Mbps**

单从微架构上看，RK3576 小核为顺序执行 Cortex-A53（512KB 共享 L2），大核为乱序执行 Cortex-A72（1MB 共享 L2），单核算力相差超过 2 倍，且 GMAC0 默认为单硬件队列、单中断。因此最容易产生的初步假设是：单颗 A53 小核的处理能力不足以支撑千兆发包。

在将问题归因于芯片算力之前，更稳妥的做法是先在干净的参考平台上建立基准对照。

## 标准开发板基线对照：RK3576 小核跑千兆的实际 CPU 开销

在一块干净的 RK3576 标准 EVB（`eth1` 直连千兆 PHY，`dma-coherent` 与硬件 TSO 正常开启，无网桥与 VLAN）上关闭 `irqbalance` 避免中断迁移，使用千兆对端执行 10 组对照测试，同时统计 `/proc/stat` 每核精确 `us / sy / hi / si` 与 `/proc/net/snmp` 的 TCP 重传计数增量：

| 用例 | 中断核 | 调频策略 | 方向 | 压测进程绑定 | 实测带宽 | TCP 重传 | 中断核 CPU 占用（5s 采样） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 大核基线 RX | 大核 `cpu4` | `performance` | RX（收） | 不绑 | `932 Mbps` | `0` | `cpu4: 9.2% (si=6.6%)` |
| 大核基线 TX | 大核 `cpu4` | `performance` | TX（发） | 不绑 | `939 Mbps` | `0` | `cpu4: 7.0% (si=6.5%)` |
| 小核基线 RX | 小核 `cpu2` | `performance` | RX（收） | 不绑 | `931 Mbps` | `0` | `cpu2: 7.4% (si=6.4%)` |
| 小核基线 TX | 小核 `cpu2` | `performance` | TX（发） | 不绑 | **`940 Mbps`** | `0` | **`cpu2: 9.5% (si=8.8%)`** |
| 小核同核竞争 TX | 小核 `cpu2` | `performance` | TX（发） | `taskset -c 2` | **`940 Mbps`** | `79` | **`cpu2: 16.7% (s=4.0%, si=12.4%)`** |
| 小核同簇错核 TX | 小核 `cpu2` | `performance` | TX（发） | `taskset -c 3` | `940 Mbps` | `0` | `cpu2: 8.7% (si=8.5%)` |
| 小核跨簇大核 TX | 小核 `cpu2` | `performance` | TX（发） | `taskset -c 4` | `940 Mbps` | `0` | `cpu2: 8.5% (si=8.3%)` |
| 小核 4 流并发 TX | 小核 `cpu2` | `performance` | TX（发） | `-P 4` | **`945 Mbps`** | `0` | **`cpu2: 11.8% (si=11.0%)`** |
| 小核同核竞争 RX | 小核 `cpu2` | `performance` | RX（收） | `taskset -c 2` | `941 Mbps` | `0` | `cpu2: 34.4% (s=9.6%, si=23.7%)` |
| 小核默认调频 TX | 小核 `cpu2` | `schedutil + dmc_ondemand` | TX（发） | 不绑 | **`938 Mbps`** | `0` | `cpu2: 19.1% (si=18.2%)`（1.416GHz / DDR 528MHz） |

这组基线数据明确否定了“A53 小核无法支撑千兆吞吐”的假设：

- 在标准环境下，单颗 A53 小核承载 **940 Mbps TX 仅占用 9.5% CPU**；
- 即使将压测进程与网卡中断显式绑定至同一个小核 `cpu2`，TX 仍能达到 **940 Mbps**，总占用仅 **16.7%**；
- 在默认动态调频策略（`schedutil` 1.416GHz + DDR 528MHz）下，TX 依然稳定在 **938 Mbps**。

对比可见，问题设备与标准 EVB 使用同一颗 SoC，但小核单位带宽的 CPU 开销高出了近一个数量级，瓶颈应位于软件路径或驱动配置。

## 多流并发反降：定位瓶颈位于单包处理开销

回到问题设备（中断固定在 `cpu2`，压测前背景服务占用约 20% `cpu2` 算力），通过 `taskset` 控制 `iperf3` 运行核心并对比单流与 4 流（`-P 4`）表现：

| 测试命令（中断固定在 `cpu2`） | 吞吐量 | `Retr`（重传） | 推论 |
| --- | --- | --- | --- |
| `taskset -c 4 iperf3 -c <PC>`（大核单流） | `706 ~ 767 Mbps` | `0` | 零重传，排除 RGMII 误码或物理链路丢包 |
| `taskset -c 3 iperf3 -P 4 -c <PC>`（小核 4 流） | `568 Mbps` | `0` | 与大核 4 流成绩基本一致 |
| `taskset -c 4 iperf3 -P 4 -c <PC>`（大核 4 流） | `563 Mbps` | `0` | 迁移至大核无收益，排除 `iperf3` 用户态进程瓶颈 |
| `taskset -c 2 iperf3 -P 4 -c <PC>`（同中断核 4 流） | `502 Mbps` | `0` | 与中断共享 `cpu2` 后吞吐线性下降，说明 `cpu2` 已达满载 |

其中最具指向性的现象是：**开启 4 流并发后，总吞吐反而从 `706 ~ 767 Mbps` 降至 `563 Mbps`。**

若瓶颈来自单条 TCP 流的拥塞窗口或 TSQ 限流，多流并发通常会提升聚合带宽；多流反降是**单包固定开销（per-packet cost）过高**的典型特征——4 流下每条流的 `Cwnd` 从单流的 `863 KB` 缩小至 `270 ~ 325 KB`，发送更分散且返回 ACK 更难合并，单位带宽触发的包数与软中断次数上升，导致已经满载的 `cpu2` 更快触顶。

> **实用命令：在无 `mpstat` 的精简环境中采样每核 `us / sy / hi / si`**
>
> 部分 Buildroot/BusyBox 镜像未安装 `mpstat`，且 `procps-ng` 默认进度条模式会将 `sy / hi / si` 合并显示。可直接利用 `/proc/stat` 与 `awk` 采样 3 秒差值（兼容 `sh` 与 `bash`）：
>
> ```bash
> cat /proc/stat > /tmp/s1; sleep 3
> awk 'NR==FNR{if(/^cpu[0-9]/)for(i=2;i<=8;i++)a[$1,i]=$i;next}
> /^cpu[0-9]/{t=0;for(i=2;i<=8;i++){d[i]=$i-a[$1,i];t+=d[i]}if(t==0)t=1;
> printf "%-5s us=%4.1f%% sy=%4.1f%% hi=%4.1f%% si=%4.1f%% id=%5.1f%%\n",
> $1,100*(d[2]+d[3])/t,100*d[4]/t,100*d[7]/t,100*d[8]/t,100*d[5]/t}' /tmp/s1 /proc/stat
> rm -f /tmp/s1
> ```

## 逐层核查卸载状态：定位 `br0` 与 VLAN 子接口级联失效

围绕“为何仅 TX 路径单包开销显著升高，而 RX 仍能达到 900Mbps”，重点核查 3 项配置：`dma-coherent`、Netfilter/网桥过滤规则，以及物理口与虚拟出口的硬件卸载状态。

```bash
# 核查 GMAC0 设备树 dma-coherent（存在，排除软件 Cache 同步开销）
ls -l /proc/device-tree/ethernet@2a220000/dma-coherent

# 核查 br_netfilter 与 iptables 规则量（未加载 br_netfilter，iptables 仅 7 行）
sysctl net.bridge.bridge-nf-call-iptables 2>/dev/null
iptables-save 2>/dev/null | wc -l

# 对比物理口 eth0 与业务出口 br0 的卸载状态
ethtool -k eth0 | grep -E "tcp-segmentation|tx-checksumming|rx-checksumming|generic-"
ethtool -k br0  | grep -E "tcp-segmentation|tx-checksumming|rx-checksumming|generic-"
```

核查结果显示 `dma-coherent` 与防火墙均无异常，关键差异出现在 `eth0` 与 `br0` 的卸载特性上：

```text
# eth0（物理网卡）：RX/TX 卸载均已启用
rx-checksumming: on
tx-checksumming: on
tcp-segmentation-offload: on
        tx-tcp-segmentation: on
generic-segmentation-offload: on
generic-receive-offload: on

# br0（LAN 业务出口）：TSO 与 GSO 均被内核禁用
rx-checksumming: off [fixed]
tx-checksumming: on
tcp-segmentation-offload: off
        tx-tcp-segmentation: off [requested on]
generic-segmentation-offload: off [requested on]
generic-receive-offload: on
```

尝试在用户态手动开启 `br0` 的 `sg / gso / tso`，内核拒绝变更：

```text
# ethtool -K br0 sg on gso on tso on
Actual changes:
tx-scatter-gather: off [requested on]
tx-generic-segmentation: off [requested on]
tx-tcp-segmentation: off [requested on]
Could not change any device features
```

结合 `ip link show master br0` 与 `ifconfig -a` 还原出设备的完整网络拓扑——这是一个典型的 **Router-on-a-Stick（单口 Trunk 双 VLAN 复用 + 有线/无线二层桥接）** 结构：

![RK3576 单口 Trunk VLAN + Bridge 网络拓扑与卸载失效路径图](/images/rk3576-vlan-bridge-tso-topology.svg)

`ifconfig -a` 的发包统计进一步印证了 TSO 未生效：

- `br0`：`TX bytes = 3,482,947,283` / `TX packets = 2,304,809` ≈ **`1,511.2 字节/包`**
- `eth0.200`（VLAN LAN 子接口）：均值同样为 **`1,511.2 字节/包`**
- `eth0`（物理接口）：均值同样为 **`1,511.2 字节/包`**

3.2 GiB 流量全程均以 1500B 标准以太网帧发送，没有任何 TSO/GSO 聚合包。继续查看 VLAN 子接口 `eth0.200` 的卸载状态：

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

由此确认：`eth0.200` 不仅禁用了 `SG`、`TSO`、`GSO`，连硬件 **`TX Checksum`** 也处于关闭状态。发包路径因此同时承担了软件分段（包数增加约 40 倍）与 CPU 软件校验和计算双重负载。

## 对照实验分析：为何移除 `br0` 后吞吐能回到 900Mbps

在等待内核重新编译期间，还做了一组对照验证——保持中断绑定在小核 `cpu2` 不变，临时将 `eth0.200` 移出网桥，把业务 IP 直接配置在 `eth0.200` 上：

```bash
echo 2 > /proc/irq/<IRQ>/smp_affinity_list
ip link set eth0.200 nomaster
ip addr del 192.168.10.2/24 dev br0
ip addr add 192.168.10.2/24 dev eth0.200
```

移除 `br0` 后，中断仍在小核 `cpu2`，双向测速立即恢复至 **900 Mbps**。

这一结果容易带来误解，使人得出“加上 `br0` 网桥后小核带不动千兆”的结论。但结合每包处理量看，真实逻辑恰好相反：

- 在该对照实验中，未打补丁的 `eth0.200` 仍然处于**无 TSO、无硬件 TX Checksum** 的状态；小核在每秒处理约 7 万个 1500B 小包并软件计算校验和的条件下依然能跑到 900Mbps，只是 CPU 余量已所剩无几；
- 加入 `br0` 后，这约 7 万个/秒的碎包逐一增加了一层网桥 FDB 查表与转发路径，最终使 `cpu2` 触及 100% 上限，吞吐回落到 700Mbps；
- 如果把 64KB 硬件 TSO 类比为批量货运、1500B 软切包类比为拆成 40 趟零担运输：移除 `br0` 只是减少了一道关卡，治标不治本；恢复硬件 TSO 后，每秒经过 `br0` 的包数从 **~70,000 次降至 ~1,800 次**（降幅约 40 倍），且取消软件校验和，保留 `br0` 同样能在小核上以低 CPU 占用跑满千兆。

## 内核源码根因追踪

沿 `eth0 -> eth0.200 -> br0` 查阅 Linux 6.1 源码，可以完整还原卸载能力逐层丢失的机制。

### 根因起点：`stmmac_dvr_probe()` 未初始化 `ndev->vlan_features`

在 `drivers/net/ethernet/stmicro/stmmac/stmmac_main.c` 中，驱动配置了物理接口的硬件特性：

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

驱动为 `eth0` 启用了 `SG`、`IP_CSUM`、`IPV6_CSUM`、`TSO` 与 `TSO6`，但**未设置 `ndev->vlan_features`**，该字段保持默认值 `0`。

### VLAN 子接口丢失 TX 卸载，而 RX 卸载不受影响

在 `net/8021q/vlan_dev.c` 的 `vlan_dev_fix_features()` 中，802.1Q 虚拟设备按如下规则计算下层卸载能力：

```c
lower_features = netdev_intersect_features((real_dev->vlan_features |
                                            NETIF_F_RXCSUM),
                                           real_dev->features);

if (lower_features & (NETIF_F_IP_CSUM | NETIF_F_IPV6_CSUM))
    lower_features |= NETIF_F_HW_CSUM;
features = netdev_intersect_features(features, lower_features);
features |= old_features & (NETIF_F_SOFT_FEATURES | NETIF_F_GSO_SOFTWARE);
```

这段逻辑直接解释了前文观察到的收发不对称现象：

- **TX 方向**：由于 `real_dev->vlan_features == 0`，`lower_features` 不包含 `NETIF_F_SG`、`NETIF_F_IP_CSUM / IPV6_CSUM` 与 `NETIF_F_TSO`，导致 `eth0.200` 丧失全部 TX 硬件卸载；
- **RX 方向**：代码中显式并入了 `NETIF_F_RXCSUM`，且 `GRO` 不依赖 `NETIF_F_SG`，因此收包路径的硬件校验和与 GRO 聚合均保持生效，小核收包仍可轻松达到 900Mbps。

### 网桥 `br0` 级联禁用 `TSO` 与 `GSO`

在 `net/bridge/br_if.c` 的 `br_features_recompute()` 中，网桥会基于各从口能力重新计算自身特性：

```c
mask = features;
features &= ~NETIF_F_ONE_FOR_ALL;   /* 清除 SG / TSO 等特性位，等待从口聚合 */

list_for_each_entry(p, &br->port_list, list) {
    features = netdev_increment_features(features, p->dev->features, mask);
}
```

`br0` 下的无线从口（`wlan0 / wlan1`）本身不支持 `NETIF_F_SG`，而有线从口 `eth0.200` 又因 `stmmac` 未设 `vlan_features` 失去了 `NETIF_F_SG`，重算后 `br0` 的 `NETIF_F_SG` 为 `0`。

随后 `net/core/dev.c` 中的 `netdev_fix_features()` 执行特性依赖校验：

```c
/* TSO requires that SG is present as well. */
if ((features & NETIF_F_ALL_TSO) && !(features & NETIF_F_SG))
    features &= ~NETIF_F_ALL_TSO;

/* Software GSO depends on SG. */
if ((features & NETIF_F_GSO) && !(features & NETIF_F_SG))
    features &= ~NETIF_F_GSO;
```

因缺少 `NETIF_F_SG`，内核强制清除了 `br0` 的 `NETIF_F_ALL_TSO` 与 `NETIF_F_GSO`。这正是 `ethtool -k br0` 输出 `off [requested on]` 且用户态 `ethtool -K` 无法修改的根本原因。

## 修复方案与 DWMAC 5.10a 硬件限制说明

找到 `ndev->vlan_features == 0` 后，需要注意：**不能仅在 `stmmac_dvr_probe()` 中补加 `ndev->vlan_features |= ndev->features;` 而不改动发送路径。**

### 硬件约束：DWMAC 5.10a 硬件 VLAN 插入与 TSO 的冲突

从启动日志可见，RK3576 GMAC 的 IP 核心为 **Synopsys DWMAC CORE 5.10a（`Synopsys ID: 0x51`）**。Linux 上游补丁 **`net: stmmac: Enable TSO on VLANs`**（作者 Furong Xu）明确记录了该系列核心（含 DWMAC 5.10a / 5.20a 及 DWXGMAC 3.20a）的硬件限制：

- 当发包携带硬件加速 VLAN Tag（`skb_vlan_tag_present(skb)`）且驱动通过 DMA 描述符硬件插入 VLAN Tag（`stmmac_vlan_insert()`）配合 TSO 分段时，硬件 TSO 引擎仅会在**第 1 个分片**保留 VLAN Tag，**第 2 ~ N 个分片均会丢失 VLAN Tag**；
- 缺少 802.1Q Tag 的后续分片进入交换机 Trunk 口后会被丢弃或错误转发，导致 VLAN 业务异常。

### 完整最小修复补丁（对标 Linux 上游）

参考上游方案，需在 `drivers/net/ethernet/stmicro/stmmac/stmmac_main.c` 同步修改两处：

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

> 说明：不同 Linux 6.1 子版本的丢包统计字段略有差异（较早版本为 `priv->dev->stats.tx_dropped++`，较新版本合并至 `priv->xstats.tx_dropped++`），移植时按所在分支上下文匹配即可。

关键实现细节说明：

1. **`ndev->vlan_features |= ndev->features;` 位于 `#ifdef STMMAC_VLAN_TAG_USED` 之前**：避免将 `NETIF_F_HW_VLAN_*` 拷入 `vlan_features` 而触发 `vlan_dev_init()` 中的 Q-in-Q 警告；
2. **`stmmac_tso_xmit()` 入口调用 `__vlan_hwaccel_push_inside(skb)`**：在计算 `proto_hdr_len` 之前将 4 字节 802.1Q 头写入 `skb->data` 并清除 `vlan_present`。随后 `skb_tcp_all_headers(skb)` 自动涵盖这 4 字节，`stmmac_vlan_insert()` 返回 `false` 跳过硬件插 Tag，DWMAC 5.10a 的 TSO 引擎会将完整的 `Eth + 802.1Q VLAN + IP + TCP` 头部复制到每个分片；
3. **与网桥内无线接口兼容**：`NETIF_F_SG` 与 `NETIF_F_ALL_TSO` 属于 `NETIF_F_ONE_FOR_ALL`，只要 `eth0.200` 恢复 `SG + TSO + CSUM`，即便 `br0` 下同时桥接不支持 `SG` 的 `wlan0 / wlan1`，`br0` 仍会自动启用 `SG / TSO / GSO`；发往无线口的大包则由内核在无线接口发送前自动完成软件回退分段。

### 实机验证结果

合入补丁并重新烧录验证后：

- `ethtool -k eth0.200` 与 `ethtool -k br0` 中的 `tx-checksumming`、`scatter-gather`、`tcp-segmentation-offload`、`generic-segmentation-offload` 均自动恢复为 `on`；
- 压测期间 `ethtool -S eth0` 的 `tx_tso_frames` 计数稳定增长，确认硬件 VLAN TSO 实际生效；
- 保持 `br0` + `eth0.200` 拓扑与小核 `cpu2` 中断绑定不变，`iperf3` 单流及多流双向吞吐均恢复至 **900+ Mbps**，小核 CPU 占用显著回落。

## 排查经验总结

- **先建立干净基线，再判断硬件边界**：在标准参考板上做对照测试，能够快速区分“芯片算力上限”与“特定软件路径开销异常”，避免过早得出错误结论。
- **多流并发吞吐低于单流，优先核查单包固定开销**：在零重传的前提下，`-P 4` 吞吐低于单流往往意味着软中断核已饱和且单位带宽包数异常偏高，应重点排查 TSO/GSO、校验和卸载、Netfilter 与 DMA Coherent 配置。
- **多层虚拟网络设备需逐层核对 `ethtool -k`**：物理口显示 `on` 不代表上层虚拟接口生效；遇到 `off [requested on]` 时，应沿设备栈向下追踪被 `fix_features` 裁减的依赖项。
- **修改驱动前先检索上游提交历史**：看似只需补充 `ndev->vlan_features` 的改动，结合上游 `net: stmmac: Enable TSO on VLANs` 才能同时规避 DWMAC 5.10a 硬件 VLAN TSO 分片丢 Tag 的隐蔽缺陷。
