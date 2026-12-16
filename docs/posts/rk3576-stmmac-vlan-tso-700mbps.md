---
title: RK3576 小核跑不满千兆？一次收发不对称的 Linux 网络排查手记
description: 从“绑小核收包 900Mbps、发包只有 700Mbps”的现象出发，完整演示如何基于初始反馈拆解假设、精读 iperf3 / ethtool / ifconfig 原始输出与 PPS 算术，并 4 跳逆查 Linux 6.1 源码定位 stmmac 缺失 vlan_features 与 DWMAC 5.10a 硬件 VLAN TSO 约束。
---

# RK3576 小核跑不满千兆？一次收发不对称的 Linux 网络排查手记

在一台基于 RK3576（Linux 6.1）的嵌入式网关设备上测试千兆以太网时，出现了一个颇有迷惑性的现象：网卡中断放在大核上，双向稳跑 **900+ Mbps**；可一旦把中断固定到 Cortex-A53 小核并锁死满频，收包依然 **900 Mbps**，发包却停在 **700 Mbps**。

这篇文章不按事后“上帝视角”直接抛答案，而是完整还原一次底层排错的真实推理过程：**拿到现象后如何做初步分析与假设拆解、为什么敲每一条命令、怎样从 `iperf3` / `ethtool` / `ifconfig` 输出里做定量计算，以及如何顺着线索 4 跳逆查内核源码并避开隐藏的硬件约束**。

::: tip 零基础导读
如果对文中涉及的 **LAN / WAN、802.1Q VLAN 打 Tag、Trunk / Access、Linux 网桥（`br0`）、软中断、SG / TSO / GSO / GRO 硬件卸载** 还不熟悉，建议先阅读配套图解入门篇：[《零基础图解 Linux 网络核心概念：从 LAN/WAN、VLAN、网桥到 TSO/SG 硬件卸载》](/posts/linux-networking-basics-illustrated)。
:::

## 硬件拓扑与复现流程

先交代清楚设备的完整软硬件环境与复现步骤，确保后续每一步分析都建立在清晰的数据流之上。

### 硬件连接与板端接口栈

- **主控与网卡**：RK3576（4×Cortex-A53 小核 `cpu0~3` + 4×Cortex-A72 大核 `cpu4~7`，Linux 6.1）；千兆网口 `eth0` 对应 GMAC0（`stmmac` 驱动，单硬件收发队列、单中断）。
- **外部交换机拓扑**：典型的 **单口 Trunk 双 VLAN（Router-on-a-Stick）** 架构——`eth0` 通过 RGMII 1Gbps 固定速率接入外部 Switch 的 Trunk 口；Switch 内部划分 WAN（Access VLAN 100，接上联路由器）和 LAN（Access VLAN 200，其中 1 个下行口直连千兆测试 PC `192.168.10.100`）。
- **板端虚拟接口**：内核在 `eth0` 上拆出 `eth0.100`（WAN，独立路由）和 `eth0.200`（LAN）；为统一有线与无线局域网，系统将 `eth0.200` 与无线 AP 接口 `wlan0 / wlan1` 一并加入软件网桥 `br0`，并将网关 LAN 地址 `192.168.10.2/24` 配在 `br0` 上。

![RK3576 网关硬件连接与 iperf3 测试拓扑](/images/rk3576-test-topology.svg)

### 复现步骤与初始现象

1. 在接在 Switch LAN 下行口的测试 PC（`192.168.10.100`）启动服务端：`iperf3 -s`。
2. 在 RK3576 板端停用 `irqbalance` 防止中断迁移，查出 `eth0` 中断号并固定到目标核，同时将大小核簇和内存频域（DMC）全部锁定在 `performance` 满频：

```bash
# 如运行了 irqbalance，先停用避免中断漂移（如 killall irqbalance）
grep eth0 /proc/interrupts

# 将 GMAC0 中断绑到小核 cpu2（对照组改为 4），并锁定全部频域满频
echo 2 > /proc/irq/<IRQ>/smp_affinity_list
echo performance > /sys/devices/system/cpu/cpufreq/policy0/scaling_governor
echo performance > /sys/devices/system/cpu/cpufreq/policy4/scaling_governor
echo performance > /sys/devices/platform/dmc/devfreq/dmc/governor
```

3. 在板端执行双向吞吐测试：

```bash
# 板端发包 TX（开发板 -> PC）：iperf3 -> br0 -> eth0.200 -> eth0 -> Switch -> PC
iperf3 -c 192.168.10.100

# 板端收包 RX（PC -> 开发板）：PC -> Switch -> eth0 -> eth0.200 -> br0 -> iperf3
iperf3 -c 192.168.10.100 -R
```

实测出现明显的方向不对称：

- **中断绑在大核 `cpu4`**：TX 与 RX 双向均稳跑 **900+ Mbps**；
- **中断绑在小核 `cpu2`**：**RX 依然 900 Mbps**，但 **TX 停在 700 Mbps**，锁满频后无任何改善。

## 初步分析：拆解假设并制定排查路线

动手查日志之前，先把初始现象里已经包含的硬信息提炼出来，收窄边界：

- **排除动态降频**：RK3576 有两套独立 `cpufreq` 策略（`policy0` 管小核簇与总线，`policy4` 管大核簇），两者连同 `dmc` 均已锁满 `performance` 仍卡在 700Mbps；
- **排除协商与对端瓶颈**：切大核双向 900+ Mbps，说明千兆物理协商与测试 PC 正常；
- **抓出最关键的切入点（收发不对称）**：在 Linux 网络栈中，同等带宽下通常**收包（RX）比发包（TX）更消耗单核 CPU**。小核连更重的收包都能稳跑 900Mbps，直接动摇了“A53 算力绝对带不动千兆”的第一直觉。

围绕“**为何仅在中断绑小核 + 发包（TX）方向受限**”，我们将所有可能原因收敛为 4 个独立、可证伪的候选假设，并定下验证路线：

| 候选假设 | 合理怀疑依据 | 验证手段 | 证伪 / 锁定判据 |
| --- | --- | --- | --- |
| **假设 1**：A53 微架构算力或核间调度开销 | DTS 中 A53 `capacity-dmips-mhz = 485`（512KB L2），不足 A72 `1024`（1MB L2）的一半；单队列单中断下可能发生同核撞车或跨簇缓存迁移 | 同款 RK3576 干净 EVB 建基线（测大小核、同核竞争、跨簇发包与动态降频） | 若干净 EVB 小核 CPU 占用极低且稳跑 940Mbps，**证伪假设 1** |
| **假设 2**：物理层仅 TX 方向误码丢包 | RX 正常不代表 RGMII TX 延时无边缘误码，偶发重传会把 TCP 拉低到 700Mbps | 故障板跑 `iperf3`，观察 `Retr`（重传）列 | `Retr = 0` 即**证伪假设 2** |
| **假设 3**：单流被 TSQ 或 TX 合并延迟限速 | 小核回收 TX 描述符略慢叠加 `stmmac` 合并等待，可能卡出单流发送空泡 | 故障板对比单流与 `-P 4` 4 流并发 | 若 `-P 4` 拉高总速则证实；若 4 流反降则**证伪假设 3** |
| **假设 4**：TX 路径额外开销或硬件卸载失效 | 发包经 `br0 -> eth0.200 -> eth0`，若存在软件刷 Cache、防火墙过滤或 TSO/CSUM 失效，单包成本会放大数倍，小核先满载 | 前三项排除后，查 `dma-coherent`、Netfilter、逐层 `ethtool -k` 与 `ifconfig -a` 计数 | 定位具体失效层与放大每包开销的机制 |

接下来严格按这张路线图逐个验证。

## 验证假设 1：干净 EVB 基线测出 A53 真实上限

找来一块同款 RK3576 标准 EVB（`eth1` 直连千兆 PHY，`dma-coherent` 与硬件 TSO 正常开启，**无 VLAN 与网桥**），停掉 `irqbalance`，对照测试大核/小核、同核竞争（`taskset -c 2`）、跨簇发包（`taskset -c 4`）、4 流并发及默认动态降频，并统计 `/proc/stat` 5 秒精确 `sy / si` 占用：

| 测试场景（RK3576 标准 EVB） | 中断核 | 调频策略 | 压测进程绑定 | TX 带宽 | TCP 重传 | 中断核 CPU 占用（5s） |
| --- | --- | --- | --- | --- | --- | --- |
| 大核基线 | 大核 `cpu4` | `performance` | 不绑 | `939 Mbps` | `0` | `cpu4: 7.0% (si=6.5%)` |
| 小核基线 | 小核 `cpu2` | `performance` | 不绑 | **`940 Mbps`** | `0` | **`cpu2: 9.5% (si=8.8%)`** |
| 小核同核竞争 | 小核 `cpu2` | `performance` | `taskset -c 2` | **`940 Mbps`** | `79` | **`cpu2: 16.7% (sy=4.0%, si=12.4%)`** |
| 小核 4 流并发 | 小核 `cpu2` | `performance` | `-P 4` | **`945 Mbps`** | `0` | **`cpu2: 11.8% (si=11.0%)`** |
| 小核默认调频 | 小核 `cpu2` | `schedutil + ondemand` | 不绑 | **`938 Mbps`** | `0` | `cpu2: 19.1% (si=18.2%)`（1.416GHz / DDR 528MHz） |

::: details 展开查看完整 10 组标准 EVB 基线测试数据（含 RX 方向与跨核对照）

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

结果一目了然：小核 `cpu2` 跑满 **940 Mbps TX 仅占用 9.5% CPU**；故意挤在同核也只占 `16.7%`（同期同核 RX 占 `34.4%`，正好印证收包比发包更吃 CPU）；跨簇大核发包更只有 `8.5%`。

**结论：假设 1 证伪。** RK3576 小核承载千兆发包有数倍算力余量，异常一定出在故障网关板自身的链路或软件路径中。

## 验证假设 2 与假设 3：从 `iperf3` 日志锁定“单包开销”

回到故障网关板（中断固定在 `cpu2`，压测前后台服务约占 `cpu2` 20% 算力），用 `taskset` 分别把 `iperf3` 绑在 `cpu2 / cpu3 / cpu4` 并对比单流与 4 流（`-P 4`）。先看最能说明问题的两段原始输出：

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

4 组定向测试汇总如下：

| 测试命令（中断固定在 `cpu2`） | 实测带宽 | `Retr` | 单流 `Cwnd` | 判读结论 |
| --- | --- | --- | --- | --- |
| `taskset -c 4 iperf3 -c 192.168.10.100`（大核单流） | `706 ~ 767 Mbps` | `0` | `822 ~ 863 KB` | 避开 `cpu2` 抢占后略高于默认 `700 Mbps`；**`Retr=0` 证伪假设 2** |
| `taskset -c 3 iperf3 -P 4 -c 192.168.10.100`（小核 4 流） | `568 Mbps` | `0` | `298 ~ 327 KB` | 4 流总速不升反降，**证伪假设 3** |
| `taskset -c 4 iperf3 -P 4 -c 192.168.10.100`（大核 4 流） | `563 Mbps` | `0` | `279 ~ 325 KB` | 进程迁大核无收益，排除用户态算力瓶颈 |
| `taskset -c 2 iperf3 -P 4 -c 192.168.10.100`（同中断核 4 流） | `502 Mbps` | `0` | `151 ~ 270 KB` | 抢占 `cpu2` 后吞吐再掉 60Mbps，证明 `cpu2` 已满载 |

**怎么读出背后的核心指纹？** 零重传下“1 流跑 767M、4 流反而跌到 563M”，直指**单包固定开销过高**：从 `Cwnd` 列可见，4 流把每条流的窗口从 `863 KB` 切碎到 `279 ~ 325 KB`，发包更分散、返回 ACK 更难合并，传输同等字节需要触发更多次包处理与软中断，已饱和的 `cpu2` 只好把总吞吐往下让。

::: details 实用技巧：在无 mpstat 的嵌入式镜像中精确采样每核 hi / si

很多 Buildroot / BusyBox 镜像没有 `mpstat`，且精简版 `top` 常把 `sy / hi / si` 合并显示。可直接对 `/proc/stat` 做 3 秒差值（兼容 `sh` 与 `bash`）：

```bash
cat /proc/stat > /tmp/s1; sleep 3
awk 'NR==FNR{if(/^cpu[0-9]/)for(i=2;i<=8;i++)a[$1,i]=$i;next}
/^cpu[0-9]/{t=0;for(i=2;i<=8;i++){d[i]=$i-a[$1,i];t+=d[i]}if(t==0)t=1;
printf "%-5s us=%4.1f%% sy=%4.1f%% hi=%4.1f%% si=%4.1f%% id=%5.1f%%\n",
$1,100*(d[2]+d[3])/t,100*d[4]/t,100*d[7]/t,100*d[8]/t,100*d[5]/t}' /tmp/s1 /proc/stat
rm -f /tmp/s1
```

:::

**结论：假设 2、假设 3 证伪，嫌疑全部收敛至假设 4。**

## 深挖假设 4：精读 `ethtool` 与 `ifconfig`，定位卸载断点

围绕**假设 4**，在 `br0 -> eth0.200 -> eth0` 路径上能够成倍放大每包开销的嫌疑只有三类：DMA Cache 同步、Netfilter 防火墙钩子、硬件卸载失效。按“从快到慢”逐项过筛：

```bash
# 1. 查 dma-coherent（节点存在，硬件缓存一致性已开启，排除软件刷 Cache）
ls -l /proc/device-tree/ethernet@2a220000/dma-coherent

# 2. 查网桥 Netfilter 与 iptables（未加载 br_netfilter，iptables 仅 7 行空表）
sysctl net.bridge.bridge-nf-call-iptables 2>/dev/null
iptables-save 2>/dev/null | wc -l

# 3. 对比物理口 eth0 与业务出口 br0 的卸载状态
ethtool -k eth0 | grep -E "tcp-segmentation|tx-checksumming|rx-checksumming|generic-"
ethtool -k br0  | grep -E "tcp-segmentation|tx-checksumming|rx-checksumming|generic-"
```

### 从 `ethtool -k` 的 `off [requested on]` 抓出异常信号

第 3 条命令立刻露出破绽：

```text
# 物理口 eth0：收发硬件卸载全部正常开启
rx-checksumming: on
tx-checksumming: on
tcp-segmentation-offload: on
        tx-tcp-segmentation: on
generic-segmentation-offload: on
generic-receive-offload: on

# 业务出口 br0：TSO 与 GSO 被关闭，且标记为 [requested on]
rx-checksumming: off [fixed]
tx-checksumming: on
tcp-segmentation-offload: off
        tx-tcp-segmentation: off [requested on]
generic-segmentation-offload: off [requested on]
generic-receive-offload: on
```

读 `ethtool -k` 重点看方括号注释：`off [fixed]` 是设备类型天生不支持，而 **`off [requested on]` 代表软件层希望开启，但内核在做特性依赖检查时发现底层缺条件，强行将其关闭**。

试着强开 `br0` 并查看其成员口：

```bash
ethtool -K br0 sg on gso on tso on
ip link show master br0
```

```text
# 1) 内核拒绝开启，且额外暴露出 tx-scatter-gather (SG) 也被强关
Actual changes:
tx-scatter-gather: off [requested on]
tx-generic-segmentation: off [requested on]
tx-tcp-segmentation: off [requested on]
Could not change any device features

# 2) br0 下挂 1 个有线 VLAN 子接口 + 2 个无线 AP 接口
4: eth0.200@eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> ... master br0
9: wlan0:         <BROADCAST,MULTICAST,UP,LOWER_UP> ... master br0
11: wlan1:        <BROADCAST,MULTICAST,UP,LOWER_UP> ... master br0
```

### 从一份 `ifconfig -a` 输出里算出 5 条关键结论

接着抓一份压测后的 `ifconfig -a` 原始计数，做一次定量核实：

```text
br0       Link encap:Ethernet  HWaddr 02:00:00:10:00:02
          inet addr:192.168.10.2  Bcast:0.0.0.0  Mask:255.255.255.0
          UP BROADCAST RUNNING MULTICAST  MTU:1500  Metric:1
          RX packets:78800 errors:0 dropped:0 overruns:0 frame:0
          TX packets:2304809 errors:0 dropped:0 overruns:0 carrier:0
          collisions:0 txqueuelen:1000
          RX bytes:4119509 (3.9 MiB)  TX bytes:3482947283 (3.2 GiB)

eth0      Link encap:Ethernet  HWaddr 02:00:00:10:00:01
          UP BROADCAST RUNNING MULTICAST  MTU:1500  Metric:1
          RX packets:78801 errors:0 dropped:0 overruns:0 frame:0
          TX packets:2304985 errors:0 dropped:0 overruns:0 carrier:0
          collisions:0 txqueuelen:1000
          RX bytes:5537979 (5.2 MiB)  TX bytes:3482988181 (3.2 GiB)
          Interrupt:64

eth0.200  Link encap:Ethernet  HWaddr 02:00:00:10:00:01
          UP BROADCAST RUNNING MULTICAST  MTU:1500  Metric:1
          RX packets:78800 errors:0 dropped:0 overruns:0 frame:0
          TX packets:2304871 errors:0 dropped:0 overruns:0 carrier:0
          collisions:0 txqueuelen:1000
          RX bytes:4119509 (3.9 MiB)  TX bytes:3482960288 (3.2 GiB)

eth0.100  UP BROADCAST RUNNING MULTICAST  MTU:1500
          RX packets:0 ...   TX packets:114 ...  TX bytes:27893 (27.2 KiB)

wlan0     UP BROADCAST RUNNING MULTICAST  MTU:1500
          RX packets:0 ...   TX packets:0 ...
```

从这份平平无奇的输出里，5 步就能算出完整量化证据：

- **异常计数清零**：各接口 `errors / dropped / overruns / carrier / collisions` 全为 `0`，排除队列溢出与载波抖动；
- **三层 1:1 透传、无旁路干扰**：`br0`（`2,304,809`）≈ `eth0.200`（`2,304,871`）≈ `eth0`（`2,304,985`），且 `eth0.100` 收包与 `wlan0 / wlan1` 收发全为 `0`；
- **平均包长直验零 TSO**：`TX bytes ÷ TX packets` 在三层接口上分别是 `1,511.2 B`、`1,511.1 B`、`1,511.1 B`。标准以太网 `1500B MTU + 14B 头 = 1514B` 满帧（混入少量 66B 控制包后约 `1511B`），直接印证 **3.2 GiB 流量全程没有任何包走过 64KB 硬件 TSO**；
- **带宽换算每秒发包数（PPS），量化 40 倍差距**：
  - 受限在 `706 Mbps` 时：`706,000,000 bit/s ÷ 8 ÷ 1,511 B ≈ 58,400 包/秒`
  - 无 TSO 推满 `900 Mbps` 时：`900,000,000 bit/s ÷ 8 ÷ 1,511 B ≈ 74,500 包/秒`
  - 开启 64KB 硬件 TSO 跑满 `940 Mbps` 时：`940,000,000 bit/s ÷ 8 ÷ 65,536 B ≈ 1,793 次/秒`（约 `1,800 次/秒`）
  - 两端相差 `74,500 ÷ 1,800 ≈ 41 倍`；
- **RX 侧交叉验真（ACK 与 18 字节 L2+VLAN 头差）**：
  - `br0` / `eth0.200` 均 `4,119,509 ÷ 78,800 ≈ 52.3 B/包`，正好是 PC 回传的纯 TCP ACK（`20B IPv4 + 32B 含时间戳 TCP 头 = 52B`，每约 29 发包回 1 ACK）；
  - `eth0` 与 `eth0.200` 的 `RX bytes` 差 `(5,537,979 - 4,119,509) ÷ 78,800 = 18.0 B/包`，严丝合缝等于 **`14B 以太网头 + 4B 802.1Q VLAN Tag`**（`stmmac` 收包统计含 L2+VLAN 头，`vlan_do_receive()` 剥掉 18B 头后统计 `skb->len`）。

### 顺藤摸瓜查下层：锁定 `eth0.200` 断点

`br0` 的 `SG / TSO` 依赖成员口继承；无线口 `wlan0 / wlan1` 不支持 `SG` 属常态，因此断点必然出在有线成员口 `eth0.200` 上。一查 `ethtool -k eth0.200`，果然如此：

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

至此断点被精确钉死在 **`eth0`（全 `on`）↔ `eth0.200`（TX 卸载全 `off [requested on]`）** 之间。需要留意一个细节：上层 `br0` 虽然表面显示 `tx-checksumming: on`（网桥默认保留 `NETIF_F_HW_CSUM`），但报文出桥进入 `eth0.200` 时，内核发送路径 `validate_xmit_skb()` 发现下层无硬件校验和能力，仍会在此处回退为 CPU 软件计算。小核因此同时背上了“约 40 倍碎包 + 逐包 CPU 软件校验和”两副重担。

### 插曲警示：为何“拆掉 `br0` 回到 900Mbps”是个误导假象？

在等待编译内核期间，现场做了一组对照实验——保持中断仍在 `cpu2`，把 `eth0.200` 移出网桥并将 IP 直接配到 `eth0.200` 上：

```bash
echo 2 > /proc/irq/<IRQ>/smp_affinity_list
ip link set eth0.200 nomaster
ip addr del 192.168.10.2/24 dev br0
ip addr add 192.168.10.2/24 dev eth0.200
```

一测速，双向立刻回到 **900 Mbps**。如果停在这里，很容易错怪成“Linux 网桥太重，小核带不动 `br0`”。

但拿刚才的账本一算就能识破这个假象：把 64KB TSO 比作**满载大货车**，1500B 软切包比作**40 辆零担小车**。拆掉 `br0` 时，`eth0.200` 依然无 TSO、无硬件 TX 校验和，小核靠吃满算力勉强把每秒 `74,500` 个碎包推到 900M，CPU 余量早已见底；加上 `br0` 多过一道 FDB 查表，小核立刻触顶 100%，跌回 700M（`58,400 包/秒`）。问题不在网桥慢，而在大货车被挡在路外——恢复硬件 TSO 把过桥包数降到 `~1,800 次/秒`，留着 `br0` 小核一样轻松跑满千兆。

## 逆查 Linux 6.1 内核源码：四步闭环所有疑问

手握 `eth0 全 on → eth0.200 全 off [requested on] → br0 拒绝开启 SG/TSO/GSO` 这条证据链，顺着 `ethtool -K` 报错由上往下做 4 跳逆查，几分钟即可定位根因：

### 从 `ethtool -K` 报错追进 `netdev_fix_features()`

`ethtool -K` 最终进入 `net/core/dev.c` 的 `netdev_fix_features()`，内核在此写明了强依赖规则：

```c
/* TSO requires that SG is present as well. */
if ((features & NETIF_F_ALL_TSO) && !(features & NETIF_F_SG))
    features &= ~NETIF_F_ALL_TSO;

/* Software GSO depends on SG. */
if ((features & NETIF_F_GSO) && !(features & NETIF_F_SG))
    features &= ~NETIF_F_GSO;
```

没有 `NETIF_F_SG`，内核强制清除 `TSO` 与软件 `GSO`，这解释了 `br0` 为何拒绝用户态修改并留下 `[requested on]`。

### 追查 `br0` 的 `SG` 来源：`br_features_recompute()`

追进 `net/bridge/br_if.c` 的 `br_features_recompute()`：

```c
mask = features;
features &= ~NETIF_F_ONE_FOR_ALL;   /* 先清除 SG / TSO 等位，再按从口聚合 */

list_for_each_entry(p, &br->port_list, list) {
    features = netdev_increment_features(features, p->dev->features, mask);
}
```

网桥先清除 `NETIF_F_ONE_FOR_ALL`（含 `NETIF_F_SG` 与 `NETIF_F_GSO_SOFTWARE`），再对所有成员口取并集。`wlan0 / wlan1` 本身无 `SG`，有线口 `eth0.200` 又丢了 `SG`，聚合结果自然拿不到 `NETIF_F_SG`。

### 追查 VLAN 特性继承：`vlan_dev_fix_features()` 与收发路径差异

再往下一层，打开 `net/8021q/vlan_dev.c` 的 `vlan_dev_fix_features()`：

```c
lower_features = netdev_intersect_features((real_dev->vlan_features |
                                            NETIF_F_RXCSUM),
                                           real_dev->features);

if (lower_features & (NETIF_F_IP_CSUM | NETIF_F_IPV6_CSUM))
    lower_features |= NETIF_F_HW_CSUM;
features = netdev_intersect_features(features, lower_features);
features |= old_features & (NETIF_F_SOFT_FEATURES | NETIF_F_GSO_SOFTWARE);
```

关键就在第 1 句——**VLAN 子接口继承的硬件能力，取决于底层物理网卡的 `real_dev->features` 与 `real_dev->vlan_features` 的交集**。开篇“收包 900M、发包 700M”的悬念至此彻底闭环：

- **TX 发包（自上而下）**：因 `eth0->vlan_features` 缺少 `SG / IP_CSUM / IPV6_CSUM / TSO`，交集过滤后 `eth0.200` 失去全部发送卸载，并级联关闭 `br0` 的 `TSO / GSO`；
- **RX 收包（自下而上）**：数据包先抵达**物理网卡 `eth0`**——在 `stmmac_rx()` 中硬件先完成接收校验和验证（置 `skb->ip_summed = CHECKSUM_UNNECESSARY`），随即在物理口 NAPI 中调用 `napi_gro_receive()` 完成 802.1Q 帧的 GRO 聚合，**之后**才解复用交给 `eth0.200` 与 `br0`。物理口 `eth0` 自身的 `NETIF_F_RXCSUM` 与 `NETIF_F_GRO` 均为 `on`，不受 `vlan_features` 缺失影响（即便 `ethtool -k eth0.200` 显示 `rx-checksumming: off [fixed]` 也不影响收包加速）。

### 回到 `stmmac` 驱动搜 `vlan_features`：定位 `stmmac_dvr_probe()`

在 `drivers/net/ethernet/stmicro/stmmac/` 中搜索 `vlan_features`，零有效赋值。打开 `stmmac_main.c` 中的 `stmmac_dvr_probe()`：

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

驱动配置了 `hw_features` 与 `features`，独独漏设了 `ndev->vlan_features`（后续 `register_netdevice()` 仅默认补入 `NETIF_F_HIGHDMA`，`SG / TX CSUM / TSO` 位均为 `0`）。

## 修复与避险：从 `dmesg` 与主线历史绕开 DWMAC 5.10a 硬件约束

找到漏设 `ndev->vlan_features` 后，**切忌只补一行代码就草草收工**。改动网卡硬件卸载前，先做两项核查：

1. **读启动 `dmesg` 确认 GMAC IP 版本**：

```text
rk_gmac-dwmac 2a220000.ethernet: User ID: 0x30, Synopsys ID: 0x51
rk_gmac-dwmac 2a220000.ethernet:     DWMAC4/5
rk_gmac-dwmac 2a220000.ethernet: TSO feature enabled
```

`Synopsys ID: 0x51` 对应 **Synopsys DWMAC CORE 5.10a**。

2. **查 Linux 主线提交历史**：主线曾先补上 `vlan_features` 却刻意禁掉 `NETIF_F_TSO`，直到上游补丁 **`net: stmmac: Enable TSO on VLANs`**（作者 Furong Xu）才揭示并解决该系列核心（DWMAC 5.10a / 5.20a 与 DWXGMAC 3.20a）的硬件约束：
   - 启用硬件 VLAN 插入（`stmmac_vlan_insert()` 通过 DMA 描述符插 Tag）叠加硬件 TSO 分段时，硬件引擎只会给 **第 1 个分片** 保留 802.1Q Tag，**第 2 ~ N 个分片全部丢失 VLAN Tag**；
   - 丢 Tag 的后续分片进入交换机 Trunk 口会被丢弃或错转，表现为小包 `ping` 全通、大流量 TCP 卡死。

### 对标上游的完整最小补丁

移植到 Linux 6.1 需将主线两步合并，在 `drivers/net/ethernet/stmicro/stmmac/stmmac_main.c` 同步修改两处：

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

> 移植提示：不同 Linux 6.1 子版本的丢包统计字段略有差异（较早版本为 `priv->dev->stats.tx_dropped++`，较新版本统一至 `priv->xstats.tx_dropped++`），按所在分支上下文对齐即可。

三个关键实现细节：

1. **`vlan_features` 赋值位于 `#ifdef STMMAC_VLAN_TAG_USED` 之前**：避免把物理口专用的单层硬件 VLAN 加速位（`NETIF_F_HW_VLAN_*`）混入 `vlan_features`，防止向 VLAN 子接口及 Q-in-Q 嵌套场景错误宣告硬件 VLAN 加速能力；
2. **入口调用 `__vlan_hwaccel_push_inside(skb)`**：在计算 `proto_hdr_len` 前将 4 字节 802.1Q 头直接写入 `skb->data` 并清除 `vlan_present`，使 `skb_tcp_all_headers(skb)` 自动涵盖 VLAN 头且 `stmmac_vlan_insert()` 返回 `false`，TSO 硬件随之把完整的 `Eth + VLAN + IP + TCP` 头复制到每一个分片；
3. **网桥内共存无线口依然安全**：`NETIF_F_SG` 与 `NETIF_F_ALL_TSO` 均属 `NETIF_F_ONE_FOR_ALL`，有线口 `eth0.200` 恢复卸载后 `br0` 自动开启全套卸载；发往无 `SG` 的 `wlan0 / wlan1` 的大包则由内核在入无线驱动前自动走软件分段回退。

### 补丁前后全景与 3 项硬指标验收

把整条链路的卸载断点、补丁切入点与发包形态对比浓缩在一张图里：

![RK3576 VLAN + Bridge 卸载失效断点与补丁前后对比图](/images/rk3576-vlan-bridge-tso-topology.svg)

合入补丁并保持 `br0 -> eth0.200 -> eth0` 拓扑与小核 `cpu2` 中断绑定不变，同步验收 3 项硬指标——`ethtool -k` 全 `on`、`ethtool -S eth0 | grep tx_tso_frames` 压测期间持续增长、`iperf3` 单/多流满速：

| 观测维度（中断固定在小核 `cpu2`） | 补丁前 | 补丁后 |
| --- | --- | --- |
| `eth0.200` 卸载状态 | `TX CSUM / SG / TSO / GSO` 全 `off` | 全部恢复 `on` |
| `br0` 卸载状态 | `SG / TSO / GSO` 为 `off [requested on]` | 全部恢复 `on` |
| 发包平均尺寸 & 过桥包速率 | `1,511 B/包`（`706M` 约 `58,400/s`；`900M` 约 `74,500/s`） | `64KB 硬件 TSO`（`900M+` 仅约 `1,800/s`，`tx_tso_frames` 递增） |
| `iperf3` 单流 / 4 流 TX（保留 `br0`） | `706 Mbps` / `563 Mbps` | **单流与多流双向均 `900+ Mbps`** |

## 复盘：排查路线图与可复用自检清单

将整套从现象、假设拆解、日志精算到源码逆查的推理链收束为一张路线图：

![六步排查推理路线：从反直觉现象到内核源码与上游补丁](/images/rk3576-debug-reasoning-chain.svg)

这类问题并不局限于 RK3576 或 `stmmac`。只要在嵌入式 Linux（网关、工控机、边缘设备）上叠加了 `VLAN`、`Bridge`、`Bonding` 或 `VXLAN`，上线前都值得按以下 4 步做一遍自检：

- **先拆假设、再建物理口基线**：用干净直连链路测出芯片与驱动的真实算力下限，迅速切分“硬件瓶颈”与“软件路径开销”；
- **精读 `iperf3` 与 `ifconfig` 做定量验真**：看 `Retr` 排丢包、看 `-P 4` 与 `Cwnd` 判单包开销，用 `TX bytes ÷ TX packets` 换算平均包长与 PPS，几秒就能确认 TSO 是否生效；
- **多层虚拟口逐层查 `ethtool -k`**：物理口 `on` 不代表虚拟口继承成功，紧盯 `off [requested on]` 顺着 `netdev_fix_features()` 向下定位第一个断开的接口；
- **动驱动卸载前先查 IP 版本与上游历史**：从 `dmesg` 确认硬件核心 ID 再检索 Linux mainline 提交，提前避开硬件卸载的边界约束。
