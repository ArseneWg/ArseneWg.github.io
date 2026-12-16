---
title: RK3576 小核跑不满千兆？一次收发不对称的 Linux 网络排查手记
description: 从“绑小核收包 900Mbps、发包只有 700Mbps”的反直觉现象出发，完整展示每一步的排查切入点、命令选择逻辑、关键日志与计数判读，以及 4 跳逆查 Linux 6.1 内核源码定位 stmmac 缺失 vlan_features 与 DWMAC 5.10a 硬件 VLAN TSO 约束的全过程。
---

# RK3576 小核跑不满千兆？一次收发不对称的 Linux 网络排查手记

在一台基于 RK3576（Linux 6.1）的嵌入式网关设备上测千兆以太网吞吐时，我们碰到了一个颇让人困惑的现象：GMAC0 网卡中断落在大核上时，双向都能稳跑 **900+ Mbps**；可一旦把中断固定到 Cortex-A53 小核并锁死满频，收包依然 **900 Mbps**，发包却掉到了 **700 Mbps**。

这篇文章不只记录最终补丁，更想完整呈现**面对一个“看上去很像硬件瓶颈”的问题时，如何找准切入点、为什么敲每一条命令、从哪一行日志和源码输出里推导出下一步**。如果你也在嵌入式 Linux 上做网络性能或驱动排查，希望这套一步步收敛问题的思路能直接派上用场。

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

### 测试步骤、异常现象与第一切入点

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

看到这组数字，第一反应很容易给出一个看似合理的结论：“Cortex-A53 是顺序执行小核、共享 512KB L2，单核算力不到乱序执行 A72 的一半，GMAC0 又是单队列单中断——小核跑不满千兆很正常吧？”

但这里藏着**排查的第一个切入点**：在 Linux 网络栈里，同等带宽下**收包（RX）通常比发包（TX）更消耗 CPU**（后文标准板实测数据也印证了这一点：同核竞争时 RX 占 `34.4%`，TX 仅占 `16.7%`）。既然小核连更重的收包都能稳跑 900Mbps，发包反而卡在 700Mbps，就先别急着给芯片算力下定论，也别盲目去调 TCP 缓冲区参数——**第一步应该先建立一块干净标尺，把“芯片硬件上限”和“业务软件开销”彻底拆开。**

## 先建标尺：为什么第一步先测干净 EVB，以及怎么设计对照组？

遇到疑似算力瓶颈，直接在复杂的业务系统里盲调参数往往事倍功半。我们找来一块同款 RK3576 标准 EVB（`eth1` 直连千兆 PHY，`dma-coherent` 与硬件 TSO 正常开启，**没有 VLAN 和网桥**），停掉 `irqbalance`，针对性地设计了 5 组控制变量实验：

- **大核 vs 小核基线**：摸清 A53 跑千兆的真实 CPU 占用；
- **小核同核竞争（`taskset -c 2`）**：故意把 `iperf3` 和网卡中断强行挤在同一颗小核，检验极限争抢下会不会掉速；
- **小核 4 流并发（`-P 4`）**：验证多连接并发是否会让小核软中断吃紧；
- **默认动态调频（`schedutil + ondemand`）**：故意不锁满频，排除 CPU / DDR 频点差异。

同时对 `/proc/stat` 做 5 秒差分采样，记录中断核精确的 `sy / si` 占比与 TCP 重传：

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

**怎么读这组基线数据？** 盯住最核心的一个数字——小核 `cpu2` 跑满 **940 Mbps TX 仅占用 9.5% CPU（`si=8.8%`）**；哪怕把压测进程塞到同一颗核也只占 `16.7%`，连默认降频（1.416GHz / DDR 528MHz）都能稳跑 `938 Mbps`。

这一步直接把排查方向定死了：**芯片硬件算力至少留有 5~10 倍余量，问题 100% 在这台网关设备自身的软件路径或驱动配置里。**

## 反常的线索：怎么从几行 `iperf3` 输出里切分 4 类嫌疑？

回到故障网关板（中断固定在 `cpu2`，压测前后台服务约占 `cpu2` 20% 算力）。此时千兆跑不满的嫌疑可以归为 4 类：

1. **物理层 RGMII 误码或链路丢包**；
2. **用户态 `iperf3` 发包进程本身抢不到算力**；
3. **单条 TCP 流被拥塞窗口或 TSQ 限速**；
4. **中断核 `cpu2` 处理单个数据包的开销过高，已经 100% 饱和**。

为了用最少的命令一次性切分这 4 类嫌疑，我们用 `taskset` 把 `iperf3` 分别绑到同中断核 `cpu2`、同簇另一小核 `cpu3` 和大核 `cpu4`，同时对比单流与 4 流并发（`-P 4`）。先看最关键的两段原始 `iperf3` 输出：

```text
# 大核单流：taskset -c 4 iperf3 -c 192.168.10.100
[ ID] Interval           Transfer     Bitrate         Retr  Cwnd
[  5]   0.00-1.00   sec  91.8 MBytes   767 Mbits/sec    0    822 KBytes
[  5]   1.00-2.00   sec  84.1 MBytes   706 Mbits/sec    0    863 KBytes

# 大核 4 流：taskset -c 4 iperf3 -P 4 -c 192.168.10.100
[ ID] Interval           Transfer     Bitrate         Retr  Cwnd
[  5]   0.00-1.00   sec  15.7 MBytes   131 Mbits/sec    0    325 KBytes
[  7]   0.00-1.00   sec  17.8 MBytes   149 Mbits/sec    0    318 KBytes
[  9]   0.00-1.00   sec  15.0 MBytes   126 Mbits/sec    0    279 KBytes
[ 11]   0.00-1.00   sec  18.7 MBytes   157 Mbits/sec    0    324 KBytes
[SUM]   0.00-1.00   sec  67.1 MBytes   563 Mbits/sec    0
```

汇总 4 组定向测试的对比结果：

| 测试命令（中断固定在 `cpu2`） | 实测带宽 | TCP 重传（`Retr`） | 单流 `Cwnd` | 这一组命令排除了什么？ |
| --- | --- | --- | --- | --- |
| `taskset -c 4 iperf3 -c 192.168.10.100`（大核单流） | `706 ~ 767 Mbps` | `0` | `822 ~ 863 KB` | 避开 `cpu2` 抢占后略高于默认 `700 Mbps`；**`Retr=0` 排除 RGMII 误码与物理丢包** |
| `taskset -c 3 iperf3 -P 4 -c 192.168.10.100`（小核 4 流） | `568 Mbps` | `0` | `298 ~ 327 KB` | 开启 4 流后总吞吐反而大幅下降 |
| `taskset -c 4 iperf3 -P 4 -c 192.168.10.100`（大核 4 流） | `563 Mbps` | `0` | `279 ~ 325 KB` | 把 `iperf3` 挪到算力 2 倍以上的大核毫无收益，**排除用户态进程瓶颈** |
| `taskset -c 2 iperf3 -P 4 -c 192.168.10.100`（同中断核 4 流） | `502 Mbps` | `0` | `151 ~ 270 KB` | 进程一抢占 `cpu2`，吞吐立刻再跌 60Mbps，**证明 `cpu2` 已经 100% 饱和** |

**如何从这几列数字推出核心方向？** 重点看最后两组反差——**在 `Retr=0`（零重传）的前提下，从 1 条流加到 4 条流，总带宽不升反降（`706~767 Mbps -> 563 Mbps`）**：

- 如果瓶颈在单条 TCP 流的拥塞窗口或 TSQ 限流，多开 4 条流通常会把总带宽拉高；
- 反过来，零重传却“多流越跑越慢”，是**单包固定开销（per-packet cost）过高**的典型指纹——看 `Cwnd` 列就知道，4 流并发下每条流的窗口从 `863 KB` 收缩到 `279 ~ 325 KB`，数据发送更分散、返回 ACK 更难合并。传输相同字节数需要触发更多次包处理与软中断，已经饱和的 `cpu2` 只能把总吞吐往下让。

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

至此，排查目标已经收得很窄：**什么原因能让发包路径（`br0 -> eth0.200 -> eth0`）的“每包开销”比标准 EVB 高出近一个数量级，却偏偏不影响收包？**

## 顺着发包路径排查：用 4 条命令锁定卸载断点

针对“仅 TX 单包开销异常放大”这一精确靶点，在嵌入式 Linux 网关上最常见的嫌疑只有 3 个：

1. **DMA Cache 软件同步**：设备树漏配 `dma-coherent`，导致每个发包都要 CPU 软件刷 Cache；
2. **网桥 / Netfilter 防火墙过滤**：开启了 `br_netfilter` 且 `iptables` 规则繁重，逐包过钩子；
3. **硬件卸载（TSO / GSO / SG / TX Checksum）静默失效**：大包退化成 1500B 碎包，叠加 CPU 软件算校验和。

按“从快到慢、先易后难”的顺序，4 条命令直接过筛：

```bash
# 1. 查 GMAC0 设备树 dma-coherent（若存在且为 0 字节文件，说明硬件缓存一致性已开启）
ls -l /proc/device-tree/ethernet@2a220000/dma-coherent

# 2. 查网桥防火墙钩子与 iptables 规则行数
sysctl net.bridge.bridge-nf-call-iptables 2>/dev/null
iptables-save 2>/dev/null | wc -l

# 3. 对比物理口 eth0 与业务出口 br0 的硬件卸载状态
ethtool -k eth0 | grep -E "tcp-segmentation|tx-checksumming|rx-checksumming|generic-"
ethtool -k br0  | grep -E "tcp-segmentation|tx-checksumming|rx-checksumming|generic-"
```

前两项瞬间排除：`dma-coherent` 节点存在；`br_netfilter` 未加载且 `iptables` 只有 7 行空表。异常立刻暴露在第 3 条命令的输出里：

```text
# 物理口 eth0：收发卸载均正常开启
rx-checksumming: on
tx-checksumming: on
tcp-segmentation-offload: on
        tx-tcp-segmentation: on
generic-segmentation-offload: on
generic-receive-offload: on

# 业务出口 br0：TSO 与 GSO 均被关闭，且后面挂着关键注解 [requested on]
rx-checksumming: off [fixed]
tx-checksumming: on
tcp-segmentation-offload: off
        tx-tcp-segmentation: off [requested on]
generic-segmentation-offload: off [requested on]
generic-receive-offload: on
```

**读 `ethtool -k` 的关键技巧在于区分方括号里的注解**：

- `off [fixed]`：设备类型或硬件天生不支持，属于正常状态；
- **`off [requested on]`**：**高价值异常信号**——说明上层软件“希望开启”该特性，但内核做特性依赖校验时发现底层缺了前置条件，强行把它关掉了。

为了确认内核究竟卡在哪个前置条件，我们顺手尝试手动强开 `br0` 的卸载，顺便查清 `br0` 下挂了哪些成员口：

```bash
ethtool -K br0 sg on gso on tso on
ip link show master br0
```

命令输出直接给出了两条决定性线索：

```text
# 1) 内核拒绝开启 br0 卸载，同时暴露出 tx-scatter-gather (SG) 也被强关
Actual changes:
tx-scatter-gather: off [requested on]
tx-generic-segmentation: off [requested on]
tx-tcp-segmentation: off [requested on]
Could not change any device features

# 2) br0 成员口清单：1 个有线 VLAN 子接口 + 2 个无线 AP 接口
4: eth0.200@eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> ... master br0
9: wlan0:         <BROADCAST,MULTICAST,UP,LOWER_UP> ... master br0
11: wlan1:        <BROADCAST,MULTICAST,UP,LOWER_UP> ... master br0
```

与此同时，顺手翻一眼 `ifconfig -a` 里的累计发包计数，做一笔 **3 秒除法验真**，立刻把“TSO 是否真的全程失效”量化坐实：

```text
br0       TX packets:2304809  TX bytes:3482947283 (3.2 GiB)  # 3482947283 / 2304809 ≈ 1,511.2 字节/包
eth0.200  TX packets:2304871  TX bytes:3482960288 (3.2 GiB)  # 均值同样 ≈ 1,511.1 字节/包
eth0      TX packets:2304985  TX bytes:3482988181 (3.2 GiB)  # 均值同样 ≈ 1,511.1 字节/包
```

`ifconfig` 计入 14B 以太网头，MTU 1500 对应的标准满帧为 1514B，混入少量 66B TCP ACK 后均值恰好贴近 `1,511 B`——这说明跑完 3.2 GiB 流量，**没有任何一个大包走过 64KB 硬件 TSO**。算一笔账：哪怕当前被卡在 `706 Mbps`，协议栈每秒也要处理约 **58,000 个** 小包（若要跑到 `900 Mbps` 则高达约 **74,500 个/秒**）；而启用 64KB 硬件 TSO 后，跑满 `900+ Mbps` 也只需每秒向网卡提交约 **1,800 个** 大包，软件过包次数相差超过 40 倍。

**下一步为什么立刻查 `eth0.200`？** 推理链非常直接：`br0` 是软件网桥，它的 `SG / TSO` 能力必须从成员口继承；无线口 `wlan0 / wlan1` 不支持 `SG` 属于常态，所以只要 `br0` 拿不到 `SG`，**问题一定出在有线成员口 `eth0.200` 上**。敲下 `ethtool -k eth0.200`，断点彻底浮出水面：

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

对比三层接口的观测结果：物理口 **`eth0` 全是 `on`**，上一层 VLAN 子接口 **`eth0.200` 却连 `tx-checksumming`、`SG`、`TSO`、`GSO` 全变成 `off [requested on]`**。

这里还藏着一个看日志时容易迷惑人的细节：前文 `br0` 的 `tx-checksumming` 明明显示 `on`（网桥默认保留 `NETIF_F_HW_CSUM`），为什么说 CPU 还要算软件校验和？因为数据包离开 `br0` 进入实际出口 `eth0.200` 时，内核发送路径 `validate_xmit_skb()` 检测到下层无硬件 TX 校验和能力，仍会在此处回退为 CPU 软件计算。也就是说，这颗 A53 小核同时背上了“约 40 倍碎包过桥 + 逐包 CPU 软件校验和”两副重担。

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

**怎么用前面算出的定量账本识破这个“假阳性”现象？**

- 把 64KB 硬件 TSO 想成**满载的大货车**，把无 TSO 的 1500B 软切包想成**拆成 40 辆零担小车**；
- 在拆掉 `br0` 的实验里，查看 `ethtool -k eth0.200` 会发现它依然处于**无 TSO、无硬件 TX 校验和**的状态。拆掉 `br0` 只是省掉了一道收费站（网桥 FDB 查表与转发），小核靠着吃满算力，勉强把每秒约 **74,500 辆**零担小车推到了 900Mbps，CPU 余量其实已经见底；
- 一旦挂上 `br0`，每个小包都要额外过一遍网桥转发，`cpu2` 立刻触顶 100%，吞吐回落到 700Mbps（约 **58,000 包/秒**）。

所以问题并不在于网桥太慢，而在于**大货车被挡在了路外**。只要把硬件 TSO 恢复回来，跑满 900+ Mbps 时每秒经过 `br0` 的包数会从约 **74,500 次降到约 1,800 次**，留着 `br0` 小核一样可以轻松跑满千兆。

## 顺着线索逆查 Linux 6.1 源码：4 跳定位根因

拿到 `eth0 全 on → eth0.200 全 off [requested on] → br0 拒绝开启 SG/TSO/GSO` 这条清晰的证据链后，**在庞大的 Linux 内核代码里不需要大海捞针，顺着 `ethtool -K` 报错由上往下做 4 跳逆查，几分钟就能直抵根因**：

### 从 `ethtool -K` 报错追进 `netdev_fix_features()`

`ethtool -K` 最终会进入通用网络层 `net/core/dev.c` 的 `netdev_fix_features()`。在里面一眼就能看到内核对 `NETIF_F_SG` 的强依赖规则：

```c
/* TSO requires that SG is present as well. */
if ((features & NETIF_F_ALL_TSO) && !(features & NETIF_F_SG))
    features &= ~NETIF_F_ALL_TSO;

/* Software GSO depends on SG. */
if ((features & NETIF_F_GSO) && !(features & NETIF_F_SG))
    features &= ~NETIF_F_GSO;
```

答案一目了然：**只要接口没有 `NETIF_F_SG`，内核就会无条件清掉 `TSO` 和软件 `GSO`**，并把用户期望开启的位保留为 `[requested on]`。

### 追查 `br0` 的 `SG` 来源：`br_features_recompute()`

追进网桥代码 `net/bridge/br_if.c` 的 `br_features_recompute()`：

```c
mask = features;
features &= ~NETIF_F_ONE_FOR_ALL;   /* 先清除 SG / TSO 等位，再按从口聚合 */

list_for_each_entry(p, &br->port_list, list) {
    features = netdev_increment_features(features, p->dev->features, mask);
}
```

网桥先清掉 `NETIF_F_ONE_FOR_ALL`（包含 `NETIF_F_SG` 与 `NETIF_F_GSO_SOFTWARE`），再遍历所有成员口做“只要有一个从口支持就开启”的并集聚合。因为 `wlan0 / wlan1` 本身不支持 `SG`，有线口 `eth0.200` 又丢了 `SG`，全部从口跑完一圈，`br0` 依然拿不到 `NETIF_F_SG`。

### 追查 VLAN 特性继承：`vlan_dev_fix_features()` 与收发路径差异

继续向下一层，打开 802.1Q VLAN 设备的特性修正函数——`net/8021q/vlan_dev.c` 的 `vlan_dev_fix_features()`：

```c
lower_features = netdev_intersect_features((real_dev->vlan_features |
                                            NETIF_F_RXCSUM),
                                           real_dev->features);

if (lower_features & (NETIF_F_IP_CSUM | NETIF_F_IPV6_CSUM))
    lower_features |= NETIF_F_HW_CSUM;
features = netdev_intersect_features(features, lower_features);
features |= old_features & (NETIF_F_SOFT_FEATURES | NETIF_F_GSO_SOFTWARE);
```

关键就在第 1 句——**VLAN 子接口能继承哪些硬件卸载，不是只看底层物理网卡的 `real_dev->features`，而是要与 `real_dev->vlan_features` 取交集**。

同时，文章开头那个“小核收包 900Mbps、发包只有 700Mbps”的悬念，结合收发两条路径的执行顺序，在这里严丝合缝地闭环了：

- **TX 发包方向（自上而下）**：协议栈查询出口设备 `br0` / `eth0.200` 的特性；因为底层 `eth0->vlan_features` 缺少 `SG`、`IP_CSUM / IPV6_CSUM` 与 `TSO`，交集过滤后 `eth0.200` 丧失全部发包硬件卸载，并向上级联关闭 `br0` 的 `TSO / GSO`；
- **RX 收包方向（自下而上）**：数据包先进入**物理网卡 `eth0`**——在 `stmmac_rx()` 中，硬件先完成接收校验和验证（置 `skb->ip_summed = CHECKSUM_UNNECESSARY`），随后物理口 NAPI 直接调用 `napi_gro_receive()` 对 802.1Q 帧完成 GRO 聚合，**之后**才解复用交给 `eth0.200` 和 `br0`。物理口 `eth0` 自身的 `NETIF_F_RXCSUM` 与 `NETIF_F_GRO` 均为 `on`，完全不受 `vlan_features` 缺失影响（即便 `ethtool -k eth0.200` 显示 `rx-checksumming: off [fixed]` 也不影响收包卸载），因此小核收包稳跑 900Mbps。

### 回到 `stmmac` 驱动搜 `vlan_features`：定位 `stmmac_dvr_probe()`

拿到 `vlan_features` 这个精确关键词，直接在驱动目录 `drivers/net/ethernet/stmicro/stmmac/` 中搜索 `vlan_features`，结果没有任何有效赋值。打开 `stmmac_main.c` 中的 `stmmac_dvr_probe()` 一看，真相彻底大白：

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

驱动为 `eth0` 启用了 `SG`、`IP_CSUM`、`IPV6_CSUM`、`TSO` 与 `TSO6`，却唯独漏掉了 `ndev->vlan_features`。在后续 `register_netdevice()` 中，内核核心只会默认补入 `NETIF_F_HIGHDMA`，这意味着 `eth0->vlan_features` 中的 `SG`、`TX CSUM` 与 `TSO` 位全为 `0`。

## 动代码前的最后防线：从 `dmesg` 与主线历史避开硬件约束

查到 `stmmac_dvr_probe()` 漏了 `ndev->vlan_features |= ndev->features;` 后，最容易产生一个冲动：补上这一行重新编译，是不是就能收工了？

**如果真的只补这一行，你可能会修好单测吞吐，却在真实 VLAN 业务里埋下一个更隐蔽的断流缺陷。**

在改动网卡硬件卸载代码前，养成“先看启动日志确认 IP 核版本 + 检索 Linux 主线提交历史”的习惯非常关键：

1. **先读启动 `dmesg` 确认 GMAC IP 版本**：

```text
rk_gmac-dwmac 2a220000.ethernet: User ID: 0x30, Synopsys ID: 0x51
rk_gmac-dwmac 2a220000.ethernet:     DWMAC4/5
rk_gmac-dwmac 2a220000.ethernet: TSO feature enabled
```

`Synopsys ID: 0x51` 表明 RK3576 的 GMAC 使用的是 **Synopsys DWMAC CORE 5.10a**。

2. **再检索 Linux 主线关于 `stmmac` 与 `vlan_features` / `TSO` 的提交史**：主线演进恰好揭示了一个关键陷阱——Linux 6.1 尚未配置 `ndev->vlan_features`；后续版本先补上了 `vlan_features`，却刻意写了一句 `ndev->vlan_features &= ~NETIF_F_TSO;` 禁用了 VLAN TSO；直到上游补丁 **`net: stmmac: Enable TSO on VLANs`**（作者 Furong Xu）才完整解决这一硬件约束（影响 DWMAC 5.10a / 5.20a 与 DWXGMAC 3.20a）：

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

### 补丁前后实机对比（不只看网速，更看 3 项硬指标）

把整个卸载断点、补丁切入点与补丁前后的发包形态汇总在一张图里，前后变化一目了然：

![RK3576 VLAN + Bridge 卸载失效断点与补丁前后对比图](/images/rk3576-vlan-bridge-tso-topology.svg)

合入补丁并重新烧录后，保持 `br0 -> eth0.200 -> eth0` 拓扑与中断绑定小核 `cpu2` 不变，逐项核验 3 个硬指标——① `ethtool -k eth0.200 / br0` 全恢复 `on`；② 压测期间 `ethtool -S eth0 | grep tx_tso_frames` 稳定递增（证明真走了硬件 VLAN TSO）；③ `iperf3` 单流及 4 流均恢复满速：

| 观测维度（中断固定在小核 `cpu2`） | 补丁前 | 补丁后 |
| --- | --- | --- |
| `eth0.200` 卸载状态 | `TX CSUM / SG / TSO / GSO` 全 `off` | 全部恢复 `on` |
| `br0` 卸载状态 | `SG / TSO / GSO` 为 `off [requested on]` | 全部恢复 `on` |
| 发包平均尺寸 & 过桥包速率 | `1,511 B/包`（`706 Mbps` 约 `58,000 包/s`；`900 Mbps` 约 `74,500 包/s`） | `64KB 硬件 TSO`（`900+ Mbps` 仅约 `1,800 次/s`，`tx_tso_frames` 稳定增长） |
| `iperf3` 单流 / 4 流 TX（保留 `br0`） | `706 Mbps` / `563 Mbps` | **单流与多流双向均 `900+ Mbps`** |

## 回顾整条排查推理链与可复用自检清单

把这次排查中从现象、命令输出到内核源码的每一步推导串起来，正好是一套可复用的网络性能定位路线：

![六步排查推理路线：从反直觉现象到内核源码与上游补丁](/images/rk3576-debug-reasoning-chain.svg)

回头再看最初的疑惑，故事其实很简单：那并不是一颗 Cortex-A53 小核败给了千兆以太网，而是多层虚拟网络抽象（物理口 → 802.1Q VLAN → Linux Bridge）叠加驱动漏配字段后，引发的一次静默卸载降级。

这类问题并不局限于 RK3576 或 `stmmac`。只要你在嵌入式 Linux（网关、工控机、边缘计算盒子等）上使用了 `VLAN`、`Bridge`、`Bonding` 或 `VXLAN`，上线前不妨顺手过一遍这份 4 步自检清单：

- **遇到疑似算力瓶颈，先建物理口基线**：用干净的直连链路跑出芯片与驱动的真实基准，再与业务拓扑对比，能迅速把“硬件上限”和“软件路径开销”拆开；
- **零重传但并发越跑越慢，先算平均包长**：盯紧 `iperf3` 的 `Retr` 与 `Cwnd` 列，再用 `TX bytes / TX packets` 做一次除法，若大流量 TCP 均值贴近 `1511~1514 B`，基本可以锁定 TSO/GSO 未生效；
- **多层虚拟口逐层看 `ethtool -k`**：物理口显示 `on` 并不代表上层虚拟接口继承到了卸载能力，紧盯每一层输出里的 `off [requested on]`，顺着 `netdev_fix_features` 向下找到第一个断开的接口；
- **给网卡驱动补开硬件卸载前，先查 IP 版本与上游历史**：从 `dmesg` 确认具体硬件 IP 核，再检索 Linux mainline commit，能提前规避特定版本硬件卸载的隐蔽边界约束。

希望这篇排查记录，能在你下一次面对“看起来很合理、细想却不对劲”的网络性能问题时，提供一套按图索骥的实战思路。
