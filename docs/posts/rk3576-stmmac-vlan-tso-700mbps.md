---
title: RK3576 小核跑不满千兆？一次收发不对称的 Linux 网络排查手记
description: 从一线抛来的一段现象描述与几条测试命令出发，不带事后上帝视角，按真实排错顺序逐轮分析 EVB 基线、iperf3、ethtool -k、ifconfig -a 与内核源码，一步步定位 Linux 6.1 stmmac 缺失 vlan_features 与 DWMAC 5.10a 硬件 VLAN TSO 约束。
---

# RK3576 小核跑不满千兆？一次收发不对称的 Linux 网络排查手记

排查底层网络性能问题时，事后复盘很容易写成“早知道是某处驱动漏配”的上帝视角。但真实的现场往往相反——一开始摆在面前的，只有对方发来的一两句话、几条命令和一组看似合情合理的测速数字。

这篇文章严格按**真实排错时的第一视角**展开：从最初收到的极有限反馈出发，每一轮只根据手头已有的命令输出做判断、排除猜想、决定下一条该敲什么命令，直到一层层揭开隐藏在设备里的虚拟网络拓扑、Linux 6.1 内核源码根因以及芯片硬件约束。

::: tip 零基础导读
如果对文中陆续出现的 **LAN / WAN、802.1Q VLAN 打 Tag、Trunk / Access、Linux 网桥（`br0`）、软中断、SG / TSO / GSO / GRO 硬件卸载** 还不熟悉，建议先阅读配套图解入门篇：[《零基础图解 Linux 网络核心概念：从 LAN/WAN、VLAN、网桥到 TSO/SG 硬件卸载》](/posts/linux-networking-basics-illustrated)。
:::

## 问题起点：最初收到的现象与测试命令

问题最初的反馈非常简短，来自一台基于 RK3576（4×Cortex-A53 小核 `cpu0~3` + 4×Cortex-A72 大核 `cpu4~7`，Linux 6.1）的嵌入式设备：

> “测试千兆以太网（GMAC0，`eth0`）时发现：网卡中断落在大核上，双向测速都能到 900Mbps；一旦把中断绑到小核上，就算把大小核和内存全锁满频，收包还能到 900Mbps，发包却只有 700Mbps。这是小核的性能限制吗？”

随反馈附带的只有复现命令（对端千兆测试 PC 地址为 `192.168.10.100`，已启动 `iperf3 -s`）：

```bash
# 1. 停用 irqbalance（防止中断迁移），查出 eth0 中断号并绑到小核 cpu2（对照组绑大核 cpu4）
grep eth0 /proc/interrupts
echo 2 > /proc/irq/<IRQ>/smp_affinity_list

# 2. 将小核簇、大核簇与内存频域（DMC）全部锁到 performance 满频
echo performance > /sys/devices/system/cpu/cpufreq/policy0/scaling_governor
echo performance > /sys/devices/system/cpu/cpufreq/policy4/scaling_governor
echo performance > /sys/devices/platform/dmc/devfreq/dmc/governor

# 3. 测板端发包（TX）与板端收包（RX）
iperf3 -c 192.168.10.100       # 开发板 -> PC：约 700 Mbps
iperf3 -c 192.168.10.100 -R    # PC -> 开发板：可达 900 Mbps
```

注意，**在这一刻我们手里的信息就只有这么多**——只知道芯片是 RK3576、GMAC0 单硬件队列单中断、测试结果“大核双向 900M，小核收 900M / 发 700M”，并不知道这台设备上面还配了哪些虚拟网口、网桥或外部交换机。

## 初步分析：从这几条命令与现象能推出什么？

拿到有限信息后，先不猜结论，而是把已有事实拆透：

- **排除动态降频**：RK3576 有两套独立 `cpufreq` 策略（`policy0` 管 A53 小核簇，`policy4` 管 A72 大核簇），两者连同内存 `dmc` 都已锁到 `performance` 仍卡在 700Mbps；
- **排除物理千兆协商与对端瓶颈**：中断绑大核时双向稳跑 900+ Mbps，说明网线速率协商与对端 PC 均无短板；
- **抓出最反常的切入点（收发不对称）**：在 Linux 网络栈里，同等吞吐下通常**收包（RX）比发包（TX）更消耗单核 CPU**。既然小核连更重的收包都能稳跑 900Mbps，说明 DDR / 总线带宽充裕，也直接动摇了“A53 绝对跑不满千兆”的直觉。

围绕“**为什么偏偏是小核 + 发包（TX）方向慢**”，我们列出 4 个互相独立的候选假设，并定下第一轮排查动作：

| 候选假设 | 合理依据 | 第一轮验证动作 | 证伪 / 推进判据 |
| --- | --- | --- | --- |
| **假设 1**：A53 算力差距、同核撞车或跨簇开销 | DTS 中 A53 `capacity-dmips-mhz = 485`（512KB L2），不足 A72 `1024`（1MB L2）的一半；单中断下 `iperf3` 与软中断可能抢同一颗核，或大核发包 + 小核回收带来跨簇缓存迁移 | 拿同款 RK3576 干净标准 EVB 建基线（测同核、跨簇、4 流与降频） | 若干净 EVB 小核低占用稳跑 940Mbps，**淘汰假设 1** |
| **假设 2**：物理层仅 TX 方向误码丢包 | RX 正常不能保证 TX 无误码，偶发重传会把 TCP 压到 700Mbps | 故障板跑 `iperf3` 盯紧 `Retr`（重传）列 | `Retr = 0` 即**淘汰假设 2** |
| **假设 3**：单条 TCP 流被 TSQ 或 TX 合并延迟限速 | 小核回收 TX 描述符略慢叠加驱动合并延迟，可能拉不满单流 | 故障板对比单流与 `-P 4` 4 流并发 | 若 `-P 4` 提速则证实；若反降则**淘汰假设 3** |
| **假设 4**：TX 软件发包路径有异常额外开销 | 若故障板发包路径上存在软件刷 Cache、防火墙规则或硬件卸载失效，单包开销会放大数倍，小核率先打满 | 前三项淘汰后，顺路由查出实际出口，核查 DMA、防火墙与卸载状态 | 定位具体消耗 CPU 的软件环节 |

按这张表，我们分头推进两件事：自己找一块干净的 RK3576 EVB 摸底，同时让现场跑一组 `taskset` + `-P 4` 定向压测。

## 干净 EVB 基线：先淘汰假设 1（小核算力）

手头这块 RK3576 标准 EVB（`eth1` 直连千兆 PHY，`dma-coherent` 与硬件 TSO 正常开启，无复杂虚拟网络配置），停掉 `irqbalance` 后实测 5 组关键对照，并采样 `/proc/stat` 中断核精确 `sy / si` 占用：

| 测试场景（RK3576 标准 EVB） | 中断核 | 调频策略 | 压测进程绑定 | TX 带宽 | TCP 重传 | 中断核 CPU 占用（5s） |
| --- | --- | --- | --- | --- | --- | --- |
| 大核基线 | 大核 `cpu4` | `performance` | 不绑 | `939 Mbps` | `0` | `cpu4: 7.0% (si=6.5%)` |
| 小核基线 | 小核 `cpu2` | `performance` | 不绑 | **`940 Mbps`** | `0` | **`cpu2: 9.5% (si=8.8%)`** |
| 小核同核竞争 | 小核 `cpu2` | `performance` | `taskset -c 2` | **`940 Mbps`** | `79` | **`cpu2: 16.7% (sy=4.0%, si=12.4%)`** |
| 小核 4 流并发 | 小核 `cpu2` | `performance` | `-P 4` | **`945 Mbps`** | `0` | **`cpu2: 11.8% (si=11.0%)`** |
| 小核默认调频 | 小核 `cpu2` | `schedutil + ondemand` | 不绑 | **`938 Mbps`** | `0` | `cpu2: 19.1% (si=18.2%)`（1.416GHz / DDR 528MHz） |

::: details 展开查看完整 10 组标准 EVB 基线数据（含 RX 与跨簇对照）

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

这组数据非常干脆：单颗 A53 小核跑满 **940 Mbps TX 仅占用 9.5% CPU**，故意同核竞争才占 `16.7%`（同时同核 RX 占 `34.4%`，印证收包确实更吃 CPU），跨簇大核发包更只占 `8.5%`，不锁频也能跑 `938 Mbps`。

**阶段结论：淘汰假设 1。** RK3576 小核算力至少有 5~10 倍余量，瓶颈一定在故障板自身。

## 现场 `iperf3` 定向压测：淘汰假设 2 与假设 3

紧接着现场传回了定向压测日志（中断仍固定在 `cpu2`，压测前后台服务约占 `cpu2` 20% 算力）。先看其中最关键的两段原始输出：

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

4 组 `taskset` 对比结果汇总如下：

| 现场测试命令（中断固定在 `cpu2`） | 实测带宽 | `Retr` | 单流 `Cwnd` | 直接读出的判据 |
| --- | --- | --- | --- | --- |
| `taskset -c 4 iperf3 -c 192.168.10.100`（大核单流） | `706 ~ 767 Mbps` | `0` | `822 ~ 863 KB` | 避开 `cpu2` 抢占后略高于 `700M`；**`Retr=0` 淘汰假设 2** |
| `taskset -c 3 iperf3 -P 4 -c 192.168.10.100`（小核 4 流） | `568 Mbps` | `0` | `298 ~ 327 KB` | 4 流总速不升反降，**淘汰假设 3** |
| `taskset -c 4 iperf3 -P 4 -c 192.168.10.100`（大核 4 流） | `563 Mbps` | `0` | `279 ~ 325 KB` | 进程迁大核无收益，排除用户态瓶颈 |
| `taskset -c 2 iperf3 -P 4 -c 192.168.10.100`（同核 4 流） | `502 Mbps` | `0` | `151 ~ 270 KB` | 抢占 `cpu2` 后再掉 60Mbps，确认 `cpu2` 已满载 |

**从这几行日志读出的核心信号**：在零重传的前提下，从 1 流加到 4 流总吞吐反而从 `767 Mbps` 跌到 `563 Mbps`。结合 `Cwnd` 列（从 `863 KB` 收缩到 `279 ~ 325 KB`），说明 4 条流把发送切得更零散、ACK 更难合并，传输同等数据需要经过更多次包处理与软中断——这正是**TX 单包固定开销过高**的典型指纹。

::: details 实用技巧：在无 mpstat 的嵌入式镜像中精确采样每核 hi / si

部分 Buildroot / BusyBox 镜像没有 `mpstat`，且精简版 `top` 常合并显示 `sy / hi / si`。可直接用 `/proc/stat` 做 3 秒差值（兼容 `sh` 与 `bash`）：

```bash
cat /proc/stat > /tmp/s1; sleep 3
awk 'NR==FNR{if(/^cpu[0-9]/)for(i=2;i<=8;i++)a[$1,i]=$i;next}
/^cpu[0-9]/{t=0;for(i=2;i<=8;i++){d[i]=$i-a[$1,i];t+=d[i]}if(t==0)t=1;
printf "%-5s us=%4.1f%% sy=%4.1f%% hi=%4.1f%% si=%4.1f%% id=%5.1f%%\n",
$1,100*(d[2]+d[3])/t,100*d[4]/t,100*d[7]/t,100*d[8]/t,100*d[5]/t}' /tmp/s1 /proc/stat
rm -f /tmp/s1
```

:::

**阶段结论：淘汰假设 2 与假设 3，嫌疑唯一聚焦在假设 4（TX 路径单包开销异常）。** 嵌入式 Linux 上能把发包单包开销放大数倍的头号嫌疑只有 3 个：`dma-coherent` 缺失、防火墙钩子（`br_netfilter` / `iptables`）、以及网卡硬件卸载失效。我们立刻请现场确认实际出口网口并回传这 3 项输出。

## 顺路由查出口：`ethtool -k` 牵出 `br0` 与 `off [requested on]`

现场先查路由发现，业务 IP 并不在物理口 `eth0` 上，而是挂在软件网桥 **`br0`** 上；随后传回了 3 项核查输出：

```bash
# 1. GMAC0 设备树 dma-coherent 存在 -> 排除软件刷 Cache
ls -l /proc/device-tree/ethernet@2a220000/dma-coherent
# -r--r--r-- 1 root root 0 ... dma-coherent

# 2. 未加载 br_netfilter，iptables 仅 7 行空表 -> 排除防火墙开销
sysctl net.bridge.bridge-nf-call-iptables 2>/dev/null
iptables-save 2>/dev/null | wc -l
# 7

# 3. 对比物理口 eth0 与实际业务出口 br0 的硬件卸载状态
ethtool -k eth0 | grep -E "tcp-segmentation|tx-checksumming|rx-checksumming|generic-"
ethtool -k br0  | grep -E "tcp-segmentation|tx-checksumming|rx-checksumming|generic-"
```

第 3 条命令的输出立刻抓到了第一条实质性异常：

```text
# eth0（物理网卡）：收发卸载全开
rx-checksumming: on
tx-checksumming: on
tcp-segmentation-offload: on
        tx-tcp-segmentation: on
generic-segmentation-offload: on
generic-receive-offload: on

# br0（业务出口）：TSO 与 GSO 均被关闭，且后面带着 [requested on]
rx-checksumming: off [fixed]
tx-checksumming: on
tcp-segmentation-offload: off
        tx-tcp-segmentation: off [requested on]
generic-segmentation-offload: off [requested on]
generic-receive-offload: on
```

**怎么读这个输出？** 重点在于区分方括号里的注解：`off [fixed]` 代表设备类型天生不支持，而 **`off [requested on]` 说明上层希望开启，但内核检查依赖条件时发现底层不满足，强行将其关闭**。

为了看清 `br0` 下面到底挂了哪些接口、实际发出去的包有多大、以及内核为什么拒绝开启 TSO，我们紧接着让现场回传 3 条命令的输出：`ifconfig -a`、`ip link show master br0` 和 `ethtool -K br0 sg on gso on tso on`。

## 还原网络拓扑：从 `ip link` 与 `ifconfig -a` 算出 5 条定量结论

这一批日志回传之后，设备的真实网络全貌和流量量化特征才第一次完整摆在眼前。

### 先看 `ip link`、`ethtool -K` 与真实拓扑

```text
# 1) br0 下挂了 1 个 802.1Q VLAN 子接口 + 2 个无线 AP 接口
# ip link show master br0
4: eth0.200@eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> ... master br0
9: wlan0:         <BROADCAST,MULTICAST,UP,LOWER_UP> ... master br0
11: wlan1:        <BROADCAST,MULTICAST,UP,LOWER_UP> ... master br0

# 2) 手动开启 br0 卸载被内核拒绝，同时暴露出 tx-scatter-gather (SG) 也被强关
# ethtool -K br0 sg on gso on tso on
Actual changes:
tx-scatter-gather: off [requested on]
tx-generic-segmentation: off [requested on]
tx-tcp-segmentation: off [requested on]
Could not change any device features
```

结合现场补充的外部交换机接线（`eth0` 通过 RGMII 1Gbps 接入 Switch Trunk 口，Switch 划分 WAN VLAN 100 接上联路由器、LAN VLAN 200 下行口接测试 PC `192.168.10.100`），这台设备隐藏在背后的完整网络拓扑终于浮出水面——一个典型的 **单口 Trunk 双 VLAN（Router-on-a-Stick）+ 有线/无线二层网桥** 架构：

![RK3576 网关硬件连接与 iperf3 测试拓扑](/images/rk3576-test-topology.svg)

### 再精读 `ifconfig -a` 原始计数：算出 5 条关键结论

同一批传回的 `ifconfig -a` 核心接口输出如下：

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

从这份基础命令输出里，按 5 步心算可以直接拿到完整量化依据：

- **异常计数全为 `0`**：所有接口 `errors / dropped / overruns / carrier / collisions` 均是 `0`，排除队列溢出（`txqueuelen:1000` 未溢出）与载波抖动；
- **三层 1:1 透传、无其他业务干扰**：`br0`（`2,304,809`）≈ `eth0.200`（`2,304,871`）≈ `eth0`（`2,304,985`），且 `eth0.100` 收包为 `0`、`wlan0 / wlan1` 收发全 `0`；
- **平均包长直验零 TSO**：用 `TX bytes ÷ TX packets` 一除，三层接口依次为 `1,511.2 B`、`1,511.1 B`、`1,511.1 B`。标准以太网 `1500B MTU + 14B 头 = 1514B` 满帧（混入少量 66B 控制帧后均值约 `1511B`），直接印证 **3.2 GiB 压测流量全程没有任何大包走过 64KB 硬件 TSO**；
- **带宽换算每秒发包速率（PPS），量化 40 倍开销差距**：
  - 受限于 `706 Mbps` 时：`706,000,000 bit/s ÷ 8 ÷ 1,511 B ≈ 58,400 包/秒`
  - 无 TSO 推到 `900 Mbps` 时：`900,000,000 bit/s ÷ 8 ÷ 1,511 B ≈ 74,500 包/秒`
  - 开启 64KB 硬件 TSO 跑满 `940 Mbps` 时：`940,000,000 bit/s ÷ 8 ÷ 65,536 B ≈ 1,793 次/秒`（约 `1,800 次/秒`）
  - 两端相差 `74,500 ÷ 1,800 ≈ 41 倍`；
- **RX 侧计数交叉验真**：
  - `br0` 与 `eth0.200` 的 `RX bytes ÷ RX packets` = `4,119,509 ÷ 78,800 ≈ 52.3 B/包`，正好是 PC 回传的纯 TCP ACK（`20B IPv4 + 32B 含时间戳 TCP 头 = 52B`，平均每发约 29 包回 1 ACK）；
  - `eth0` 与 `eth0.200` 的 `RX bytes` 差 `(5,537,979 - 4,119,509) ÷ 78,800 = 18.0 B/包`，严丝合缝等于 **`14B 以太网头 + 4B 802.1Q VLAN Tag`**（`stmmac` 驱动收包统计含 L2+VLAN 头，`vlan_do_receive()` 剥除 18B 头后统计 `skb->len`）。

### 锁定下一条命令：直查 `eth0.200`

既然 `ethtool -K br0` 暴露出 `br0` 拿不到 `SG`，而 `br0` 的成员口只有 `wlan0 / wlan1`（无线口无 `SG` 属常态）和 **`eth0.200`**，那么断点只可能卡在 `eth0.200` 上。立刻让现场执行 `ethtool -k eth0.200`，回传日志立刻明确了故障边界：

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

断点就此锁定在 **`eth0`（全 `on`）↔ `eth0.200`（TX 卸载全 `off [requested on]`）** 这一层边界。顺带解开前文 `br0` 的一个表面矛盾：虽然 `br0` 显示 `tx-checksumming: on`（网桥默认保留 `NETIF_F_HW_CSUM`），但报文出桥进入 `eth0.200` 时，内核发送路径 `validate_xmit_skb()` 发现下层无硬件校验和能力，仍会在此处回退为 CPU 软件计算。小核因此同时背上了“约 40 倍碎包 + 逐包 CPU 软件校验和”两副重担。

### 插曲：为什么“拆掉 `br0` 回到 900Mbps”不能归咎于网桥？

等待编补丁期间，现场还顺手做了组实验——中断仍留小核 `cpu2`，把 `eth0.200` 摘出 `br0` 并把 IP 直接配给 `eth0.200`：

```bash
echo 2 > /proc/irq/<IRQ>/smp_affinity_list
ip link set eth0.200 nomaster
ip addr del 192.168.10.2/24 dev br0
ip addr add 192.168.10.2/24 dev eth0.200
```

一测速，双向立刻回到 **900 Mbps**，很容易让人误判成“Linux 网桥太重，小核带不动 `br0`”。但对照刚才算好的账本就一目了然：把 64KB 硬件 TSO 想成**满载大货车**、1500B 软切包想成**40 辆零担小车**。拆掉 `br0` 时，`eth0.200` 依然无 TSO、无硬件校验和，小核只是省掉一道 FDB 查表、吃满余量勉强把每秒 `74,500` 个碎包推到 900M；加上 `br0` 多一道关卡便触顶跌回 700M（`58,400 包/秒`）。恢复硬件 TSO 将过桥包数降到 `~1,800 次/秒`，留着 `br0` 同样稳跑千兆。

## 逆查 Linux 6.1 内核源码：四步闭环所有疑问

拿到 `eth0 全 on → eth0.200 全 off [requested on] → br0 拒绝开启 SG/TSO/GSO` 这条日志证据链后，我们才打开内核源码，顺着 `ethtool -K` 报错由上往下做四步逆查：

### 从 `ethtool -K` 报错追进 `netdev_fix_features()`

`ethtool -K` 最终调用 `net/core/dev.c` 中的 `netdev_fix_features()`，内核在此强制约束了 `SG` 依赖：

```c
/* TSO requires that SG is present as well. */
if ((features & NETIF_F_ALL_TSO) && !(features & NETIF_F_SG))
    features &= ~NETIF_F_ALL_TSO;

/* Software GSO depends on SG. */
if ((features & NETIF_F_GSO) && !(features & NETIF_F_SG))
    features &= ~NETIF_F_GSO;
```

没有 `NETIF_F_SG`，内核强制抹掉 `TSO` 和软件 `GSO`，这正是 `br0` 显示 `off [requested on]` 且拒绝手动修改的原因。

### 追查 `br0` 的 `SG` 来源：`br_features_recompute()`

追进 `net/bridge/br_if.c` 的 `br_features_recompute()`：

```c
mask = features;
features &= ~NETIF_F_ONE_FOR_ALL;   /* 先清除 SG / TSO 等位，再按从口聚合 */

list_for_each_entry(p, &br->port_list, list) {
    features = netdev_increment_features(features, p->dev->features, mask);
}
```

网桥先清掉 `NETIF_F_ONE_FOR_ALL`（含 `NETIF_F_SG` 与 `NETIF_F_GSO_SOFTWARE`），再对全部成员口取并集。无线口 `wlan0 / wlan1` 本身无 `SG`，有线口 `eth0.200` 又丢了 `SG`，聚合后 `br0` 自然拿不到 `NETIF_F_SG`。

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

关键就在第 1 句——**VLAN 子接口继承硬件卸载时，必须与底层物理网卡的 `real_dev->vlan_features` 取交集**。最初“收包 900M、发包 700M”的悬念至此彻底闭环：

- **TX 发包（自上而下）**：因 `eth0->vlan_features` 缺少 `SG / IP_CSUM / IPV6_CSUM / TSO`，交集过滤后 `eth0.200` 失去全部发送卸载，并级联关闭 `br0` 的 `TSO / GSO`；
- **RX 收包（自下而上）**：数据包先进入**物理网卡 `eth0`**——在 `stmmac_rx()` 中硬件先完成接收校验和验证（置 `skb->ip_summed = CHECKSUM_UNNECESSARY`），随即在物理口 NAPI 中调用 `napi_gro_receive()` 对 802.1Q 帧完成 GRO 聚合，**之后**才解复用交给 `eth0.200` 和 `br0`。物理口 `eth0` 自身的 `NETIF_F_RXCSUM` 与 `NETIF_F_GRO` 均为 `on`，不受 `vlan_features` 缺失影响（即便 `ethtool -k eth0.200` 显示 `rx-checksumming: off [fixed]` 也不影响收包加速）。

### 回到 `stmmac` 驱动搜 `vlan_features`：定位 `stmmac_dvr_probe()`

在 `drivers/net/ethernet/stmicro/stmmac/` 中搜索 `vlan_features`，无任何有效赋值。翻开 `stmmac_main.c` 中的 `stmmac_dvr_probe()`：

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

驱动配置了 `hw_features` 与 `features`，独独漏设了 `ndev->vlan_features`（仅由后续 `register_netdevice()` 默认补入 `NETIF_F_HIGHDMA`，`SG / TX CSUM / TSO` 位全为 `0`）。

## 修复与避险：从 `dmesg` 与主线历史绕开 DWMAC 5.10a 硬件约束

找到漏设 `ndev->vlan_features` 后，**不要急着只加一行代码**。改动网卡硬件卸载前，再看一眼启动日志并查 Linux 主线提交历史：

```text
rk_gmac-dwmac 2a220000.ethernet: User ID: 0x30, Synopsys ID: 0x51
rk_gmac-dwmac 2a220000.ethernet:     DWMAC4/5
rk_gmac-dwmac 2a220000.ethernet: TSO feature enabled
```

`Synopsys ID: 0x51` 表明 RK3576 GMAC 核心为 **Synopsys DWMAC CORE 5.10a**。检索 Linux mainline 提交史发现：主线曾先补了 `vlan_features` 却刻意禁掉 `NETIF_F_TSO`，直到上游补丁 **`net: stmmac: Enable TSO on VLANs`**（作者 Furong Xu）才揭示并解决该系列核心（DWMAC 5.10a / 5.20a 与 DWXGMAC 3.20a）的硬件约束：

- 启用硬件 VLAN 插入（`stmmac_vlan_insert()` 通过 DMA 描述符插 Tag）并同时走硬件 TSO 分段时，硬件引擎只会给 **第 1 个分片** 保留 802.1Q Tag，**第 2 ~ N 个分片全部丢失 VLAN Tag**；
- 缺少 Tag 的后续分片进入交换机 Trunk 口会被丢弃或错转，表现为小包 `ping` 全通、大流量 TCP 卡死。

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

三个关键设计细节：

- **`vlan_features` 赋值位于 `#ifdef STMMAC_VLAN_TAG_USED` 之前**：避免把物理口专用的单层硬件 VLAN 加速位（`NETIF_F_HW_VLAN_*`）混入 `vlan_features`，防止向 VLAN 子接口及 Q-in-Q 嵌套场景错误宣告硬件 VLAN 加速能力；
- **入口调用 `__vlan_hwaccel_push_inside(skb)`**：在计算 `proto_hdr_len` 前把 4 字节 802.1Q 头直接写入 `skb->data` 并清除 `vlan_present`，使 `skb_tcp_all_headers(skb)` 自动涵盖 VLAN 头且 `stmmac_vlan_insert()` 返回 `false`，TSO 硬件随之把完整的 `Eth + VLAN + IP + TCP` 头复制到每一个分片；
- **网桥内共存无线口依然安全**：`NETIF_F_SG` 与 `NETIF_F_ALL_TSO` 均属 `NETIF_F_ONE_FOR_ALL`，有线口 `eth0.200` 恢复卸载后 `br0` 自动开启全套卸载；发往无 `SG` 的 `wlan0 / wlan1` 的大包则由内核在入无线驱动前自动走软件分段回退。

### 补丁前后全景与 3 项硬指标验收

把整条链路的卸载断点、补丁切入点与补丁前后的发包形态汇总在一张全景图里：

![RK3576 VLAN + Bridge 卸载失效断点与补丁前后对比图](/images/rk3576-vlan-bridge-tso-topology.svg)

合入补丁并保持 `br0 -> eth0.200 -> eth0` 拓扑与小核 `cpu2` 中断绑定不变，同步验收 3 项硬指标——`ethtool -k` 全 `on`、`ethtool -S eth0 | grep tx_tso_frames` 压测期间持续增长、`iperf3` 单流及 4 流均满速：

| 观测维度（中断固定在小核 `cpu2`） | 补丁前 | 补丁后 |
| --- | --- | --- |
| `eth0.200` 卸载状态 | `TX CSUM / SG / TSO / GSO` 全 `off` | 全部恢复 `on` |
| `br0` 卸载状态 | `SG / TSO / GSO` 为 `off [requested on]` | 全部恢复 `on` |
| 发包平均尺寸 & 过桥包速率 | `1,511 B/包`（`706M` 约 `58,400/s`；`900M` 约 `74,500/s`） | `64KB 硬件 TSO`（`900M+` 仅约 `1,800/s`，`tx_tso_frames` 递增） |
| `iperf3` 单流 / 4 流 TX（保留 `br0`） | `706 Mbps` / `563 Mbps` | **单流与多流双向均 `900+ Mbps`** |

## 复盘：排查路线图与可复用自检清单

把这次从一条简短反馈起步、逐轮靠日志和源码排除收敛的全过程收束成一张路线图：

![六步排查推理路线：从反直觉现象到内核源码与上游补丁](/images/rk3576-debug-reasoning-chain.svg)

只要你在嵌入式 Linux（网关、工控机、边缘设备）上叠加了 `VLAN`、`Bridge`、`Bonding` 或 `VXLAN`，面对“看起来像硬件算力不够”的吞吐异常时，都可以直接复用这 4 条排查法则：

- **先拆假设、再建物理口基线**：用干净直连链路测出芯片与驱动的真实算力下限，迅速切分“硬件瓶颈”与“软件路径开销”；
- **精读 `iperf3` 与 `ifconfig` 做定量验真**：看 `Retr` 排丢包、看 `-P 4` 与 `Cwnd` 判单包开销，用 `TX bytes ÷ TX packets` 换算平均包长与 PPS，几秒就能确认 TSO 是否生效；
- **多层虚拟口逐层查 `ethtool -k`**：物理口 `on` 不代表虚拟口继承成功，紧盯 `off [requested on]` 顺着 `netdev_fix_features()` 向下定位第一个断开的接口；
- **动驱动卸载前先查 IP 版本与上游历史**：从 `dmesg` 确认硬件核心 ID 再检索 Linux mainline 提交，提前避开硬件卸载的边界约束。
