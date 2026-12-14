---
title: RK3576 小核跑不满千兆？一次收发不对称的 Linux 网络排查手记
description: 从“绑小核收包 900Mbps、发包只有 700Mbps”的反直觉现象出发，通过干净基线对照、多流并发分析、逐层卸载排查与内核源码追踪，还原 Linux 6.1 stmmac 驱动缺失 vlan_features 与 DWMAC 5.10a 硬件 VLAN TSO 限制的完整过程。
---

# RK3576 小核跑不满千兆？一次收发不对称的 Linux 网络排查手记

在一台基于 RK3576（Linux 6.1）的嵌入式网关设备上测千兆以太网吞吐时，我们碰到了一个颇让人困惑的现象：GMAC0 网卡中断落在大核上时，双向都能稳跑 **900+ Mbps**；可一旦把中断固定到 Cortex-A53 小核并锁死满频，收包依然 **900 Mbps**，发包却掉到了 **700 Mbps**。

初看之下，这很像小核算力不足导致的瓶颈；但顺着“收发不对称”这个破绽往下查，最终却指向了 Linux 虚拟网络栈里一条极易被忽略的卸载失效链。如果你也在嵌入式 Linux 上使用 VLAN、网桥或网关架构，接下来的排查过程或许能帮你少走弯路。

::: tip 零基础导读
如果对文中提到的 **LAN / WAN、VLAN 打 Tag、Trunk / Access、Linux 网桥（`br0`）、软中断、SG / TSO / GSO / GRO 硬件卸载** 还不熟悉，建议先阅读配套图解入门篇：[《零基础图解 Linux 网络核心概念：从 LAN/WAN、VLAN、网桥到 TSO/SG 硬件卸载》](/posts/linux-networking-basics-illustrated)，再回到这篇实战排查会更轻松。
:::

## 硬件拓扑与测试流程

在开始排查前，先交待清楚这套设备的软硬件环境与复现步骤，方便后续对照每一层的数据流向。

### 硬件连接与板端网络架构

- **主控与网卡**：RK3576 采用 4×Cortex-A53 小核（`cpu0~3`）+ 4×Cortex-A72 大核（`cpu4~7`），运行 Linux 6.1；板载千兆以太网口 `eth0` 对应 GMAC0（`stmmac` 驱动，单硬件队列、单中断）。
- **外部交换机连线**：采用路由器常见的 **单口 Trunk 双 VLAN（Router-on-a-Stick）** 结构——`eth0` 通过 RGMII 1Gbps 固定速率直连外部交换机（Switch）的 Trunk 口；Switch 内部划分两个 802.1Q VLAN：WAN 口（Access VLAN 100，接上联路由器）和 LAN 下行口（Access VLAN 200，其中 1 个端口直连千兆测试 PC，IP 为 `192.168.10.100`）。
- **板端 Linux 接口栈**：内核在物理口 `eth0` 上拆出 `eth0.100`（WAN，走独立路由）和 `eth0.200`（LAN）；为了把有线与无线客户端统一在同一个局域网段，系统将 `eth0.200` 与无线 AP 接口 `wlan0 / wlan1` 一同加入软件网桥 `br0`，并将网关 LAN 业务 IP `192.168.10.2/24` 配在 `br0` 上。

![RK3576 网关硬件连接与 iperf3 测试拓扑](/images/rk3576-test-topology.svg)

### 测试步骤与异常现象

复现测试只需三步：

1. 在接在 Switch LAN 下行口的测试 PC（`192.168.10.100`）启动服务端：`iperf3 -s`。
2. 在 RK3576 板端停用 `irqbalance` 避免中断自动迁移，查出 `eth0` 中断号并将其分别绑定到大核（`cpu4`）或小核（`cpu2`），同时将大小核簇和内存频域（DMC）全部锁至 `performance` 满频：

```bash
# 如运行了 irqbalance，先停用避免中断自动迁移（如 killall irqbalance）
# 查询 GMAC0 (eth0) 中断号（下文以 <IRQ> 表示）
grep eth0 /proc/interrupts

# 固定网卡中断到小核 cpu2（对照组改为 4），并锁定大小核与内存满频
echo 2 > /proc/irq/<IRQ>/smp_affinity_list
echo performance > /sys/devices/system/cpu/cpufreq/policy0/scaling_governor
echo performance > /sys/devices/system/cpu/cpufreq/policy4/scaling_governor
echo performance > /sys/devices/platform/dmc/devfreq/dmc/governor
```

3. 在板端分别测发包（TX）与收包（RX）：

```bash
# 板端发包 TX（开发板 -> PC）：路径 iperf3 -> br0 -> eth0.200 -> eth0 -> Switch -> PC
iperf3 -c 192.168.10.100

# 板端收包 RX（PC -> 开发板）：路径 PC -> Switch -> eth0 -> eth0.200 -> br0 -> iperf3
iperf3 -c 192.168.10.100 -R
```

对照两组中断绑定结果，现象非常鲜明：

- **中断绑在大核 `cpu4`**：TX 与 RX 双向均稳定在 **900+ Mbps**；
- **中断绑在小核 `cpu2`**：
  - **收包 RX（`PC -> 开发板`）**：依然稳定 **900 Mbps**；
  - **发包 TX（`开发板 -> PC`）**：停在 **700 Mbps**，锁满频后没有任何改善。

看到这组数字，第一反应很容易给出一个看似合理的解释：Cortex-A53 是顺序执行小核、共享 512KB L2，单核算力不到乱序执行 A72 的一半，GMAC0 又是单队列单中断——小核跑不满千兆，听上去再自然不过。

但仔细想一秒，这里藏着一个不太对劲的细节：**如果真是 A53 小核算力见底，为什么通常更消耗 CPU 的收包方向能稳跑 900Mbps，发包方向却卡在了 700Mbps？**

## 先建标尺：A53 小核到底能不能跑满千兆？

遇到疑似“芯片算力不足”的问题时，直接盯着现场反复调参数往往事倍功半。更稳妥的第一步，是在同款 SoC 的干净参考板上建一条基线——先搞清楚 **RK3576 单颗 A53 小核在标准环境下跑千兆到底有多吃力**。

我们找来一块干净的 RK3576 标准 EVB（`eth1` 直连千兆 PHY，`dma-coherent` 与硬件 TSO 正常开启，没有 VLAN 和网桥），停掉 `irqbalance` 防止中断漂移，用千兆对端实测，并同步统计中断核的精确 CPU 占用与 TCP 重传：

| 测试场景（RK3576 标准 EVB） | 中断核 | 调频策略 | 压测进程绑定 | TX 实测带宽 | TCP 重传 | 中断核 CPU 占用（5s 采样） |
| --- | --- | --- | --- | --- | --- | --- |
| 大核基线 | 大核 `cpu4` | `performance` | 不绑 | `939 Mbps` | `0` | `cpu4: 7.0% (si=6.5%)` |
| 小核基线 | 小核 `cpu2` | `performance` | 不绑 | **`940 Mbps`** | `0` | **`cpu2: 9.5% (si=8.8%)`** |
| 小核同核竞争 | 小核 `cpu2` | `performance` | `taskset -c 2` | **`940 Mbps`** | `79` | **`cpu2: 16.7% (sy=4.0%, si=12.4%)`** |
| 小核 4 流并发 | 小核 `cpu2` | `performance` | `-P 4` | **`945 Mbps`** | `0` | **`cpu2: 11.8% (si=11.0%)`** |
| 小核默认调频 | 小核 `cpu2` | `schedutil + ondemand` | 不绑 | **`938 Mbps`** | `0` | `cpu2: 19.1% (si=18.2%)`（1.416GHz / DDR 528MHz） |

::: details 展开查看完整 10 组标准 EVB 基线测试数据（含 RX 方向及跨核绑定对照）

| 用例 | 中断核 | 调频策略 | 方向 | 压测进程绑定 | 实测带宽 | TCP 重传 | 中断核 CPU 占用（5s 采样） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 大核基线 RX | 大核 `cpu4` | `performance` | RX（收） | 不绑 | `932 Mbps` | `0` | `cpu4: 9.2% (si=6.6%)` |
| 大核基线 TX | 大核 `cpu4` | `performance` | TX（发） | 不绑 | `939 Mbps` | `0` | `cpu4: 7.0% (si=6.5%)` |
| 小核基线 RX | 小核 `cpu2` | `performance` | RX（收） | 不绑 | `931 Mbps` | `0` | `cpu2: 7.4% (si=6.4%)` |
| 小核基线 TX | 小核 `cpu2` | `performance` | TX（发） | 不绑 | `940 Mbps` | `0` | `cpu2: 9.5% (si=8.8%)` |
| 小核同核竞争 TX | 小核 `cpu2` | `performance` | TX（发） | `taskset -c 2` | `940 Mbps` | `79` | `cpu2: 16.7% (sy=4.0%, si=12.4%)` |
| 小核同簇错核 TX | 小核 `cpu2` | `performance` | TX（发） | `taskset -c 3` | `940 Mbps` | `0` | `cpu2: 8.7% (si=8.5%)` |
| 小核跨簇大核 TX | 小核 `cpu2` | `performance` | TX（发） | `taskset -c 4` | `940 Mbps` | `0` | `cpu2: 8.5% (si=8.3%)` |
| 小核 4 流并发 TX | 小核 `cpu2` | `performance` | TX（发） | `-P 4` | `945 Mbps` | `0` | `cpu2: 11.8% (si=11.0%)` |
| 小核同核竞争 RX | 小核 `cpu2` | `performance` | RX（收） | `taskset -c 2` | `941 Mbps` | `0` | `cpu2: 34.4% (sy=9.6%, si=23.7%)` |
| 小核默认调频 TX | 小核 `cpu2` | `schedutil + dmc_ondemand` | TX（发） | 不绑 | `938 Mbps` | `0` | `cpu2: 19.1% (si=18.2%)`（1.416GHz / DDR 528MHz） |

:::

结果非常干脆，直接推翻了最初的直觉：

- 在干净环境下，单颗 A53 小核跑满 **940 Mbps TX 仅占用 9.5% CPU**；
- 哪怕把 `iperf3` 发包进程和网卡中断硬挤在同一颗小核 `cpu2` 上，吞吐依然 **940 Mbps**，总占用也只有 **16.7%**；
- 即使不锁频，在默认动态降频（小核 1.416GHz、DDR 528MHz）下照样能跑出 **938 Mbps**。

标尺立住了，悬念反而更强了：**同一颗 RK3576、同一个内核大版本，为什么换到这台网关设备上，小核每跑 1Mbps 发包消耗的算力就高出了将近一个数量级？**

## 反常的线索：为什么并发流越多，网速反而越慢？

带着问题回到目标设备（网卡中断固定在 `cpu2`，压测前后台业务约占 `cpu2` 20% 算力）。为了定位瓶颈落在用户态进程、协议栈还是链路本身，我们用 `taskset` 做了 4 组定向测试，对比单流与 4 流并发（`-P 4`）：

| 测试命令（中断固定在 `cpu2`） | 实测带宽 | TCP 重传（`Retr`） | 说明 |
| --- | --- | --- | --- |
| `taskset -c 4 iperf3 -c 192.168.10.100`（大核单流） | `706 ~ 767 Mbps` | `0` | 避开 `cpu2` 抢占后略高于默认 `700 Mbps`；零重传，排除 RGMII 误码或链路丢包 |
| `taskset -c 3 iperf3 -P 4 -c 192.168.10.100`（小核 4 流） | `568 Mbps` | `0` | 开启 4 流后吞吐明显低于单流 |
| `taskset -c 4 iperf3 -P 4 -c 192.168.10.100`（大核 4 流） | `563 Mbps` | `0` | 把 `iperf3` 挪到大核毫无收益，排除用户态算力瓶颈 |
| `taskset -c 2 iperf3 -P 4 -c 192.168.10.100`（同中断核 4 流） | `502 Mbps` | `0` | 与中断共享 `cpu2` 后吞吐继续线性下滑，说明 `cpu2` 已饱和 |

这组实验里藏着一条非常有价值的方向性线索：**在零重传的前提下，从 1 条流加到 4 条流，总带宽不升反降，从 `706 ~ 767 Mbps` 跌到了 `563 Mbps`。**

稍微推演一下就能明白这背后的含义：

- 如果瓶颈在于单条 TCP 流的拥塞窗口、Socket 缓冲或 TSQ 限流，多开几条流通常会把总带宽拉高；
- 而在零重传时出现“并发越多、总速越慢”，几乎是指向**单包固定开销（per-packet cost）过高**——4 流并发下，每条流的拥塞窗口从单流的 `863 KB` 收缩到 `270 ~ 325 KB`，数据包切得更零散、返回 ACK 更难合并。传输同样多的数据，需要处理的包数与软中断次数变多了，已经满载的 `cpu2` 只能把总吞吐往下让。

::: details 实用技巧：在无 mpstat 的嵌入式镜像中精确采样每核 hi / si

很多 Buildroot 或 BusyBox 镜像没有 `mpstat`，且精简版 `top` 常把 `sy / hi / si` 合并显示。排查网络软中断瓶颈时，可以直接读取 `/proc/stat` 做 3 秒差值（兼容 `sh` 与 `bash`）：

```bash
cat /proc/stat > /tmp/s1; sleep 3
awk 'NR==FNR{if(/^cpu[0-9]/)for(i=2;i<=8;i++)a[$1,i]=$i;next}
/^cpu[0-9]/{t=0;for(i=2;i<=8;i++){d[i]=$i-a[$1,i];t+=d[i]}if(t==0)t=1;
printf "%-5s us=%4.1f%% sy=%4.1f%% hi=%4.1f%% si=%4.1f%% id=%5.1f%%\n",
$1,100*(d[2]+d[3])/t,100*d[4]/t,100*d[7]/t,100*d[8]/t,100*d[5]/t}' /tmp/s1 /proc/stat
rm -f /tmp/s1
```

:::

线索已经把范围缩得很窄了：**究竟是什么原因，让这台设备在发送同样数据时，每包开销比标准 EVB 高得多——而且偏偏只拖慢发包，不影响收包？**

## 顺着发包路径排查：谁悄悄关掉了硬件卸载？

对比前面建立的标准 EVB 基线，两台设备最大的差异就在开篇交代的网络架构上：标准 EVB 从物理口 `eth1` 直发千兆 PHY，而这台网关设备的 LAN 发包必须依次穿过 **`br0 -> eth0.200 -> eth0`** 三层接口。

沿着这条路径，我们逐项排查可能放大单包开销的环节：

1. **DMA Cache 同步**：检查 `/proc/device-tree/ethernet@2a220000/dma-coherent`，属性存在，硬件缓存一致性已开启，排除软件刷 Cache；
2. **防火墙与网桥过滤**：检查 `net.bridge.bridge-nf-call-iptables`（未加载 `br_netfilter`）与 `iptables-save | wc -l`（仅 7 行），排除 Netfilter 规则耗时；
3. **逐层硬件卸载状态**：对比物理口 `eth0` 与业务出口 `br0` 的 `ethtool -k` 输出——异常立刻浮出了水面：

```text
# 物理口 eth0：收发卸载均正常开启
rx-checksumming: on
tx-checksumming: on
tcp-segmentation-offload: on
        tx-tcp-segmentation: on
generic-segmentation-offload: on
generic-receive-offload: on

# 业务出口 br0：TSO 与 GSO 均被关闭，且标记为 [requested on]
rx-checksumming: off [fixed]
tx-checksumming: on
tcp-segmentation-offload: off
        tx-tcp-segmentation: off [requested on]
generic-segmentation-offload: off [requested on]
generic-receive-offload: on
```

`off [requested on]` 是一个很关键的内核信号：说明上层希望开启，但底层某个依赖条件不满足，被内核强制关掉了。果然，手动执行 `ethtool -K br0 sg on gso on tso on` 也被内核直接拒绝：

```text
Actual changes:
tx-scatter-gather: off [requested on]
tx-generic-segmentation: off [requested on]
tx-tcp-segmentation: off [requested on]
Could not change any device features
```

再回头核对一眼 `ifconfig -a` 里的累计发包计数，一笔简单的除法让现象更加直观（`ifconfig` 计入 14B 以太网头，MTU 1500 对应的标准满帧为 1514B，混入少量 66B ACK 后均值贴近 1511B）：

- `br0`：`TX bytes = 3,482,947,283` / `TX packets = 2,304,809` ≈ **`1,511.2 字节/包`**
- `eth0.200` 与 `eth0`：发包均值同样是 **`1,511.2 字节/包`**

跑完整整 3.2 GiB 的 TCP 流量，**没有任何一个大包走过 64KB 硬件 TSO**。算下来，哪怕当前被卡在 `706 Mbps`，协议栈每秒也要处理约 **58,000 个** 标准以太网小包（若要跑到 `900 Mbps` 则高达约 **74,500 个/秒**）；而启用 64KB 硬件 TSO 后，跑满 `900+ Mbps` 也只需每秒向网卡提交约 **1,800 个** 大包，软件过包次数相差超过 40 倍。

继续往下一层查 `eth0.200` 的 `ethtool -k`，情况比预想的还要彻底：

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

不仅是 `SG`、`TSO` 和 `GSO`，连 **`tx-checksumming`（硬件发送校验和）在 VLAN 子接口上也被关掉了**。这里有一个容易被忽略的细节：尽管上层 `br0` 的 `tx-checksumming` 表面显示为 `on`（网桥默认保留 `NETIF_F_HW_CSUM`），但报文离开 `br0` 进入实际出口 `eth0.200` 时，内核发送路径 `validate_xmit_skb()` 检测到下层不支持硬件 TX 校验和，仍会在此处回退为 CPU 软件计算。也就是说，这颗 A53 小核在发包时同时背上了两副重担：每秒处理约 40 倍数量的碎包，还要逐字节用 CPU 软件计算每个包的 TCP 校验和。

## 一段容易误导人的插曲：拆掉网桥后，网速回到了 900Mbps

在等待内核编译补丁的空档，现场还顺手做了一个很自然的对比实验：保持中断绑定在小核 `cpu2` 不变，临时把 `eth0.200` 从 `br0` 摘出来，把 IP 直接配到 `eth0.200` 上再跑 `iperf3`：

```bash
echo 2 > /proc/irq/<IRQ>/smp_affinity_list
ip link set eth0.200 nomaster
ip addr del 192.168.10.2/24 dev br0
ip addr add 192.168.10.2/24 dev eth0.200
```

一测速，双向吞吐立刻回到了 **900 Mbps**。

如果排查停在这一刻，几乎所有人都会顺理成章地得出另一个看似严谨的结论：“原来不是 VLAN 的锅，是 Linux 软件网桥 `br0` 太耗性能，A53 小核带不动网桥。”

但结合刚才算出的那笔账，真相其实恰好相反：

- 把 64KB 硬件 TSO 想成**满载的大货车**，把无 TSO 的 1500B 软切包想成**拆成 40 辆零担小车**；
- 在这个对比实验里，未打补丁的 `eth0.200` 依然没有 TSO 和硬件 TX 校验和。拆掉 `br0` 只是少了一道收费站（网桥 FDB 查表与转发），小核靠着吃满算力，勉强把每秒约 **74,500 辆**零担小车推到了 900Mbps，CPU 余量其实已经见底；
- 一旦挂上 `br0`，每个小包都要额外过一遍网桥转发，`cpu2` 立刻触顶 100%，吞吐回落到 700Mbps（约 **58,000 包/秒**）。

所以问题并不在于网桥太慢，而在于**大货车被挡在了路外**。只要把硬件 TSO 恢复回来，跑满 900+ Mbps 时每秒经过 `br0` 的包数会从约 **74,500 次降到约 1,800 次**，留着 `br0` 小核一样可以轻松跑满千兆。

## 深入 Linux 6.1 源码：三段代码闭环所有疑问

现在手头只剩下最后两个机制上的问题，答案都在 Linux 6.1 源码里：

1. 物理口 `eth0` 明明开启了全套卸载，为什么到了 `eth0.200` 就只丢了 **TX** 卸载，**RX** 却完好无损？
2. `br0` 的 `off [requested on]` 具体是在哪一行代码里被内核清掉的？

沿着 `eth0 -> eth0.200 -> br0` 翻看三处核心代码，所有拼图严丝合缝地对上了。

### 源头：`stmmac_dvr_probe()` 漏设了 `ndev->vlan_features`

在 `drivers/net/ethernet/stmicro/stmmac/stmmac_main.c` 中，驱动初始化物理接口的硬件特性：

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

驱动为 `eth0` 启用了 `SG`、`IP_CSUM`、`IPV6_CSUM`、`TSO` 与 `TSO6`，却唯独没有设置 `ndev->vlan_features`。在后续 `register_netdevice()` 中，内核核心只会默认补入 `NETIF_F_HIGHDMA`，这意味着 `eth0->vlan_features` 中的 `SG`、`TX CSUM` 与 `TSO` 等关键发包卸载位全部为 `0`。

### 闭环：`vlan_dev_fix_features()` 与收发路径的差异

在 `net/8021q/vlan_dev.c` 中，802.1Q VLAN 设备按以下规则向底层物理网卡继承卸载能力：

```c
lower_features = netdev_intersect_features((real_dev->vlan_features |
                                            NETIF_F_RXCSUM),
                                           real_dev->features);

if (lower_features & (NETIF_F_IP_CSUM | NETIF_F_IPV6_CSUM))
    lower_features |= NETIF_F_HW_CSUM;
features = netdev_intersect_features(features, lower_features);
features |= old_features & (NETIF_F_SOFT_FEATURES | NETIF_F_GSO_SOFTWARE);
```

文章开头那个“小核收包 900Mbps、发包只有 700Mbps”的悬念，结合收发两条路径的执行时机，在这里得到了完整解答：

- **TX 发包方向**：发包由协议栈自上而下查询出口设备能力。因为 `real_dev->vlan_features` 缺少 `SG`、`IP_CSUM / IPV6_CSUM` 与 `TSO`，经过 `netdev_intersect_features()` 交集过滤后，`eth0.200` 丧失了全部发送硬件卸载；
- **RX 收包方向**：收包则自下而上先进入**物理网卡 `eth0`**——在 `stmmac_rx()` 中，硬件先完成接收校验和验证（置 `skb->ip_summed = CHECKSUM_UNNECESSARY`），随后物理口 NAPI 直接调用 `napi_gro_receive()` 对 802.1Q 帧完成 GRO 聚合，**之后**才解复用交给 `eth0.200` 和 `br0`。物理口 `eth0` 自身的 `NETIF_F_RXCSUM` 与 `NETIF_F_GRO` 均为 `on`，完全不受 `vlan_features` 缺失的影响（哪怕 `ethtool -k eth0.200` 显示 `rx-checksumming: off [fixed]` 也不影响物理口收包卸载）。小核收包因此始终能稳跑 900Mbps。

### 传导：`br0` 为何拒绝开启 `TSO` 和 `GSO`

继续向上看 `net/bridge/br_if.c` 的 `br_features_recompute()`：

```c
mask = features;
features &= ~NETIF_F_ONE_FOR_ALL;   /* 先清除 SG / TSO 等位，再按从口聚合 */

list_for_each_entry(p, &br->port_list, list) {
    features = netdev_increment_features(features, p->dev->features, mask);
}
```

`br0` 下挂着无线口 `wlan0 / wlan1`（本身不支持 `NETIF_F_SG`）和有线口 `eth0.200`（因 `eth0->vlan_features` 未配置 `SG` 位而失去 `NETIF_F_SG`）。全部从口聚合一遍后，`br0` 依然拿不到 `NETIF_F_SG`。

紧接着，`net/core/dev.c` 中的 `netdev_fix_features()` 执行内核的特性依赖检查：

```c
/* TSO requires that SG is present as well. */
if ((features & NETIF_F_ALL_TSO) && !(features & NETIF_F_SG))
    features &= ~NETIF_F_ALL_TSO;

/* Software GSO depends on SG. */
if ((features & NETIF_F_GSO) && !(features & NETIF_F_SG))
    features &= ~NETIF_F_GSO;
```

没有 `NETIF_F_SG`，内核就会强制抹掉 `NETIF_F_ALL_TSO` 和 `NETIF_F_GSO`。这正是 `ethtool -k br0` 显示 `off [requested on]` 且用户态 `ethtool -K` 改不动的直接原因。

## 别急着只改一行：隐藏在 DWMAC 5.10a 里的硬件约束

排查到这里，很容易产生一个冲动：既然 `stmmac_dvr_probe()` 漏了 `ndev->vlan_features |= ndev->features;`，补上这一行重新编译，是不是就圆满收工了？

**如果真的只补这一行，你可能会修好单测吞吐，却在真实业务里埋下一个更隐蔽的断流缺陷。**

在修改网卡硬件卸载代码前，检索上游 Linux 主线提交历史是一个非常值得坚持的习惯。从主线演进看，Linux 6.1 尚未给 `stmmac` 配置 `ndev->vlan_features`；后续版本先补上了 `vlan_features`，却刻意禁用了其中的 `NETIF_F_TSO`——原因正是 RK3576 所用 **Synopsys DWMAC CORE 5.10a（`Synopsys ID: 0x51`）** 系列 IP 核（含 DWMAC 5.10a / 5.20a 与 DWXGMAC 3.20a）存在一条硬件约束，直到上游补丁 **`net: stmmac: Enable TSO on VLANs`**（作者 Furong Xu）才完整解决：

- 当发送路径开启硬件 VLAN Tag 插入（`stmmac_vlan_insert()` 通过 DMA 描述符填 Tag）并同时启用硬件 TSO 分段时，硬件引擎只会给 **第 1 个分片** 加上 802.1Q VLAN Tag，**第 2 ~ N 个分片全都会丢失 VLAN Tag**；
- 这些缺少 VLAN Tag 的后续分片一旦进入外部交换机的 Trunk 口，就会被交换机丢弃或错误转发——表现为小包 `ping` 全通，大流量 TCP 却频繁卡死。

### 对标上游的完整最小补丁

在 Linux 6.1 上修复该问题，需要将主线两步改动合在一起，在 `drivers/net/ethernet/stmicro/stmmac/stmmac_main.c` 同步修改两处：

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

> 移植提示：不同 Linux 6.1 子版本的丢包统计字段略有差异（较早版本为 `priv->dev->stats.tx_dropped++`，较新版本统一至 `priv->xstats.tx_dropped++`），合入时按当前分支上下文对齐即可。

这短短十几行改动里，有三个值得留意的工程细节：

1. **`ndev->vlan_features |= ndev->features;` 必须写在 `#ifdef STMMAC_VLAN_TAG_USED` 之前**：避免把物理口专用的单层硬件 VLAN 加速位（`NETIF_F_HW_VLAN_*`）混入 `vlan_features`，防止向 VLAN 子接口及 Q-in-Q 嵌套场景错误宣告硬件 VLAN 加速能力；
2. **`stmmac_tso_xmit()` 入口调用 `__vlan_hwaccel_push_inside(skb)`**：在计算协议头长度之前，先把 4 字节 802.1Q 头直接写入 `skb->data` 并清除 `vlan_present`。这样一来，`skb_tcp_all_headers(skb)` 会自然涵盖这 4 字节，`stmmac_vlan_insert()` 返回 `false` 跳过硬件插 Tag，DWMAC 5.10a 的 TSO 引擎就会把完整的 `Eth + 802.1Q VLAN + IP + TCP` 头部原样复制到每一个分片；
3. **网桥内共存无线口依然安全**：`NETIF_F_SG` 和 `NETIF_F_ALL_TSO` 属于 `NETIF_F_ONE_FOR_ALL`，只要有线从口 `eth0.200` 恢复了 `SG + TSO + CSUM`，即便 `br0` 下还桥接着不支持 `SG` 的 `wlan0 / wlan1`，`br0` 也会自动开启全套卸载；而发往无线口的大包，内核会在进入无线驱动前自动走软件分段回退，互不干扰。

### 补丁前后实机对比

把整个卸载断点、补丁切入点与补丁前后的发包形态汇总在一张图里，前后变化一目了然：

![RK3576 VLAN + Bridge 卸载失效断点与补丁前后对比图](/images/rk3576-vlan-bridge-tso-topology.svg)

合入补丁并重新烧录后，保持 `br0 -> eth0.200 -> eth0` 拓扑与中断绑定小核 `cpu2` 不变，各项指标同步恢复正常：

| 观测维度（中断固定在小核 `cpu2`） | 补丁前 | 补丁后 |
| --- | --- | --- |
| `eth0.200` 卸载状态 | `TX CSUM / SG / TSO / GSO` 全 `off` | 全部恢复 `on` |
| `br0` 卸载状态 | `SG / TSO / GSO` 为 `off [requested on]` | 全部恢复 `on` |
| 发包平均尺寸 & 过桥包速率 | `1,511 B/包`（`706 Mbps` 约 `58,000 包/s`；`900 Mbps` 约 `74,500 包/s`） | `64KB 硬件 TSO`（`900+ Mbps` 仅约 `1,800 次/s`，`tx_tso_frames` 稳定增长） |
| `iperf3` 单流 / 4 流 TX（保留 `br0`） | `706 Mbps` / `563 Mbps` | **单流与多流双向均 `900+ Mbps`** |

## 写在最后：一套可复用的虚拟网络性能自检清单

回头再看最初的疑惑，故事其实很简单：那并不是一颗 Cortex-A53 小核败给了千兆以太网，而是多层虚拟网络抽象（物理口 → 802.1Q VLAN → Linux Bridge）叠加驱动漏配字段后，引发的一次静默卸载降级。

这类问题并不局限于 RK3576 或 `stmmac`。只要你在嵌入式 Linux（网关、工控机、边缘计算盒子等）上使用了 `VLAN`、`Bridge`、`Bonding` 或 `VXLAN`，上线前不妨顺手过一遍这份 4 步自检清单：

- **遇到疑似算力瓶颈，先建物理口基线**：用干净的直连链路跑出芯片与驱动的真实基准，再与业务拓扑对比，能迅速把“硬件上限”和“软件路径开销”拆开；
- **零重传但并发越跑越慢，先算平均包长**：对比 `TX bytes / TX packets`，若大流量 TCP 均值贴近 `1500 B`，基本可以锁定 TSO/GSO 未生效；
- **多层虚拟口逐层看 `ethtool -k`**：物理口显示 `on` 并不代表上层虚拟接口继承到了卸载能力，紧盯每一层输出里的 `off [requested on]`，向下找到第一个断开的接口；
- **给网卡驱动补开硬件卸载前，先翻一遍上游历史**：硬件卸载往往伴随特定 IP 核的边界约束，提前检索 mainline commit 能省去大量线上排错成本。

希望这篇排查记录，能在你下一次面对“看起来很合理、细想却不对劲”的网络性能问题时，提供一点顺藤摸瓜的灵感。
