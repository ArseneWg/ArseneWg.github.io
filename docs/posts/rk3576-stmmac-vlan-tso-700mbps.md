---
title: RK3576 小核跑不满千兆？一次收发不对称的 Linux 网络排查手记
description: 从现场反馈与首轮基础日志（ifconfig -a、ip link、iperf3）出发，先通过收发包定量计算与现象对比提取切入点，再依次通过标准 EVB 基线、ethtool -k 与 Linux 6.1 内核源码定位 stmmac 缺失 vlan_features 与 DWMAC 5.10a 硬件 VLAN TSO 约束。
---

# RK3576 小核跑不满千兆？一次收发不对称的 Linux 网络排查手记

排查底层网络性能问题时，最容易陷入两个误区：要么凭经验直觉下结论，要么事后站在“早知道某处驱动漏配”的上帝视角倒推。真实的一线排错刚好相反——最可靠的第一步，是先把**现象描述、复现命令以及最常规的基础日志（`ifconfig -a`、`ip link`、`iperf3`）**摊在桌面上做第一手定量分析，让日志数据先指明疑点，再按证据依次排除、深入源码。

下面按这套完整的日志驱动排查链路，还原一次 RK3576 千兆发包卡在 700Mbps 的定位与修复全过程。

::: tip 零基础导读
如果对文中涉及的 **LAN / WAN、802.1Q VLAN 打 Tag、Trunk / Access、Linux 网桥（`br0`）、软中断、SG / TSO / GSO / GRO 硬件卸载** 还不熟悉，建议先阅读配套图解入门篇：[《零基础图解 Linux 网络核心概念：从 LAN/WAN、VLAN、网桥到 TSO/SG 硬件卸载》](/posts/linux-networking-basics-illustrated)。
:::

## 现场反馈与首轮基础日志

问题来自一台基于 RK3576（4×Cortex-A53 小核 `cpu0~3` + 4×Cortex-A72 大核 `cpu4~7`，Linux 6.1）的千兆网关设备：

> “测试千兆以太网（GMAC0，`eth0`）时发现：网卡中断落在大核上，双向测速都能到 900Mbps；一旦把中断绑到小核上，就算把大小核和内存全锁满频，收包（RX）还能到 900Mbps，发包（TX）却停在 700Mbps 左右。这是 A53 小核的性能限制吗？”

拿到反馈后，我们先不做任何驱动或源码猜测，按常规网络排错流程让现场回传三份最基础的现场信息：**复现命令**、**接口与链路快照（`ip link` / `ifconfig -a`）**、以及**带多流对照的 `iperf3` 压测输出**。

### 复现命令与接口拓扑快照

现场复现命令如下（对端千兆测试 PC 地址为 `192.168.10.100`，已启动 `iperf3 -s`）：

```bash
# 停用 irqbalance（防止中断迁移），查出 eth0 中断号并绑到小核 cpu2（对照组绑大核 cpu4）
grep eth0 /proc/interrupts
echo 2 > /proc/irq/<IRQ>/smp_affinity_list

# 将小核簇、大核簇与内存频域（DMC）全部锁到 performance 满频
echo performance > /sys/devices/system/cpu/cpufreq/policy0/scaling_governor
echo performance > /sys/devices/system/cpu/cpufreq/policy4/scaling_governor
echo performance > /sys/devices/platform/dmc/devfreq/dmc/governor

# 测板端发包（TX）与板端收包（RX）
iperf3 -c 192.168.10.100       # 开发板 -> PC：约 700 Mbps
iperf3 -c 192.168.10.100 -R    # PC -> 开发板：可达 900 Mbps
```

同步收集到的 `ip link show master br0` 与 `ifconfig -a` 原始输出如下（压测期间采集）：

```text
# ip link show master br0
4: eth0.200@eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue master br0 state UP
9: wlan0:         <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue master br0 state UP
11: wlan1:        <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue master br0 state UP
```

```text
# ifconfig -a（核心接口节选）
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

结合现场接线（`eth0` 通过 RGMII 1Gbps 接外部 Switch Trunk 口；Switch 划出 WAN VLAN 100 接上联网络、LAN VLAN 200 下行口接测试 PC `192.168.10.100`），这台设备的真实收发链路一目了然——业务 IP 配在软件网桥 `br0` 上，压测流量依次经过 **`br0 ↔ eth0.200 ↔ eth0 ↔ Switch ↔ PC`**：

![RK3576 网关硬件连接与 iperf3 测试拓扑](/images/rk3576-test-topology.svg)

### 现场 `iperf3` 定向压测日志

保持中断固定在小核 `cpu2`（压测前后台服务约占 `cpu2` 20% 算力），现场同步跑了单流与 4 流、不同核绑定 `iperf3` 的对比测试。先看最核心的两段原始输出：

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

4 组 `taskset` 压测汇总如下：

| 现场压测命令（中断固定在 `cpu2`） | 实测带宽 | `Retr`（重传） | 单流 `Cwnd` | 现场观察 |
| --- | --- | --- | --- | --- |
| `taskset -c 4 iperf3 -c 192.168.10.100`（大核单流） | `706 ~ 767 Mbps` | `0` | `822 ~ 863 KB` | 进程避开 `cpu2` 后略高于 `700M`，但仍上不去 |
| `taskset -c 3 iperf3 -P 4 -c 192.168.10.100`（小核 4 流） | `568 Mbps` | `0` | `298 ~ 327 KB` | 并发流数增加后，总带宽不升反降 |
| `taskset -c 4 iperf3 -P 4 -c 192.168.10.100`（大核 4 流） | `563 Mbps` | `0` | `279 ~ 325 KB` | 进程迁到大核无任何提速 |
| `taskset -c 2 iperf3 -P 4 -c 192.168.10.100`（同核 4 流） | `502 Mbps` | `0` | `151 ~ 270 KB` | 抢占中断核 `cpu2` 后总速再掉约 60Mbps |

## 初步分析：从 `ifconfig` 与 `iperf3` 日志中提取核心线索

还没改一行配置、也没打开内核源码，仅靠上面两份最普通的现场日志，就已经能把问题压缩到极小的范围。

### 精读 `ifconfig -a`：五步定量计算直指“零 TSO 碎包”

不要扫一眼 `ifconfig` 就跳过——把计数器拿来做 5 步心算，直接拿到定量依据：

- **异常计数全为 `0`**：`br0`、`eth0.200`、`eth0` 的 `errors / dropped / overruns / carrier / collisions` 全部是 `0`，直接排除发包队列溢出（`txqueuelen:1000` 未溢出）、链路抖动与硬件误码；
- **三层 1:1 透传、无杂流干扰**：发包数 `br0`（`2,304,809`）≈ `eth0.200`（`2,304,871`）≈ `eth0`（`2,304,985`），且 `eth0.100` 收包为 `0`、`wlan0 / wlan1` 收发全 `0`，说明全部压测流量纯净穿过 `br0 -> eth0.200 -> eth0`；
- **平均发包尺寸直接暴露“未走硬件 TSO”**：用 `TX bytes ÷ TX packets` 一除，三层接口结果依次为 `1,511.2 B`、`1,511.1 B`、`1,511.1 B`。标准以太网满帧为 `1500B MTU + 14B 头 = 1514B`（混入少量 66B 控制帧后均值约 `1511B`），直接说明 **3.2 GiB 压测流量全程按 1.5KB 碎包发出，根本没有启用 64KB 硬件 TSO 大包发送**；
- **按带宽换算每秒包速率（PPS），量化 40 倍包处理压力**：
  - 受限于 `706 Mbps` 时：`706,000,000 bit/s ÷ 8 ÷ 1,511 B ≈ 58,400 包/秒`
  - 无 TSO 推到 `900 Mbps` 时：`900,000,000 bit/s ÷ 8 ÷ 1,511 B ≈ 74,500 包/秒`
  - 开启 64KB 硬件 TSO 跑满 `940 Mbps` 时：`940,000,000 bit/s ÷ 8 ÷ 65,536 B ≈ 1,793 次/秒`（约 `1,800 次/秒`）
  - 两者相差 `74,500 ÷ 1,800 ≈ 41 倍`；
- **RX 侧计数交叉验真**：
  - `br0` 与 `eth0.200` 的 `RX bytes ÷ RX packets` = `4,119,509 ÷ 78,800 ≈ 52.3 B/包`，正好是测试 PC 回传的纯 TCP ACK（`20B IPv4 + 32B 含时间戳 TCP 头 = 52B`，平均每发约 29 包回 1 ACK）；
  - `eth0` 与 `eth0.200` 的 `RX bytes` 差值 `(5,537,979 - 4,119,509) ÷ 78,800 ≈ 18.0 B/包`，恰好等于 **`14B 以太网头 + 4B 802.1Q VLAN Tag`**（`stmmac` 驱动收包统计含 L2+VLAN 头，`vlan_do_receive()` 剥除 18B 头后统计 `skb->len`）。

### 结合 `iperf3` 与收发反差：排除误码与单流限速

再把 `iperf3` 日志和初始现象拼在一起，立刻再排除掉三类常见干扰：

- **排除动态降频与协商/对端瓶颈**：小核簇 `policy0`、大核簇 `policy4` 与内存 `dmc` 全锁 `performance` 满频，且大核双向稳跑 `900+ Mbps`；
- **排除物理层 TX 误码丢包**：所有 4 组压测 `Retr = 0`，链路层面没有丢包重传；
- **排除单流限速（TSQ / 中断合并空泡），锁定 `cpu2` 单包开销**：如果瓶颈是单条 TCP 流拉不满管道，开 `-P 4` 应该提速；但现场零重传下从 1 流加到 4 流，总带宽反而从 `767 Mbps` 跌到 `563 Mbps`，同时 `Cwnd` 从 `863 KB` 收缩到 `279 ~ 325 KB`。4 条流切得更散、ACK 更难合并、触发的软中断更密集，而把 `iperf3` 迁到大核 `cpu4` 毫无改善、迁到中断核 `cpu2` 再掉 60M，说明 **`cpu2` 已被过高的 TX 单包固定开销打满**；
- **最关键的反常点（收发不对称）**：在 Linux 网络栈中，同等吞吐下**收包（RX）通常比发包（TX）更消耗单核 CPU**。既然小核连更重的收包都能稳跑 `900 Mbps`，那么“A53 算力绝对跑不满千兆”的直觉非常值得怀疑。

### 收敛排查路线：按优先级逐项验证

首轮日志分析直接把无头绪的“网速慢”收敛成 3 个清晰、可独立证伪的排查目标：

| 排查方向 | 要回答的核心问题 | 验证手段 | 判定标准 |
| --- | --- | --- | --- |
| **验证小核算力上限** | 正常的 RK3576 A53 小核跑满千兆到底吃多少 CPU？DTS 中 A53 `capacity-dmips-mhz = 485`（512KB L2）约为 A72 `1024`（1MB L2）的一半，是否存在固有瓶颈？ | 拿同款 RK3576 标准 EVB 做干净物理口基线测试（含同核、跨簇、4 流、默认调频） | 若干净 EVB 小核低占用稳跑 940Mbps，彻底排除芯片算力不足 |
| **排查软件额外开销** | 发包路径是否存在软件刷 Cache 或网桥防火墙过滤？ | 查设备树 `dma-coherent`、`br_netfilter` 与 `iptables` 规则数 | 若均正常，排除 DMA 同步与防火墙开销 |
| **追查“零 TSO 碎包”根因** | `ifconfig` 已算出全程发 `1,511 B` 碎包，到底哪一层关掉了硬件卸载？ | 沿实际路径 `eth0` ↔ `eth0.200` ↔ `br0` 逐层查 `ethtool -k` | 定位第一个卸载关闭的接口边界 |

## 排除算力怀疑：干净 EVB 基线测出 A53 真实上限

我们先找来一块同款 RK3576 标准 EVB（物理口 `eth1` 直连千兆 PHY，`dma-coherent` 与硬件 TSO 正常启用，无 VLAN 与网桥），停掉 `irqbalance` 后实测 5 组核心对照，并用 `/proc/stat` 采样中断核的精确 `sy / si` 占用：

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

::: details 实用技巧：在无 mpstat 的嵌入式镜像中精确采样每核 hi / si

部分 Buildroot / BusyBox 镜像未预装 `mpstat`，且精简版 `top` 常合并显示 `sy / hi / si`。可直接对 `/proc/stat` 做 3 秒差值（兼容 `sh` 与 `bash`）：

```bash
cat /proc/stat > /tmp/s1; sleep 3
awk 'NR==FNR{if(/^cpu[0-9]/)for(i=2;i<=8;i++)a[$1,i]=$i;next}
/^cpu[0-9]/{t=0;for(i=2;i<=8;i++){d[i]=$i-a[$1,i];t+=d[i]}if(t==0)t=1;
printf "%-5s us=%4.1f%% sy=%4.1f%% hi=%4.1f%% si=%4.1f%% id=%5.1f%%\n",
$1,100*(d[2]+d[3])/t,100*d[4]/t,100*d[7]/t,100*d[8]/t,100*d[5]/t}' /tmp/s1 /proc/stat
rm -f /tmp/s1
```

:::

结论毫无歧义：正常状态下，单颗 A53 小核跑满 **940 Mbps TX 仅消耗 9.5% CPU**，故意同核竞争才占 `16.7%`（而同核 RX 占 `34.4%`，印证收包更重），不锁频也能跑 `938 Mbps`。RK3576 小核算力有 5~10 倍余量，**正式排除硬件算力不足**，问题 100% 在故障板的软件发包路径上。

## 排查发包路径：核查 DMA、防火墙与逐层 `ethtool -k`

带着“为什么 `ifconfig` 算出全程是 `1,511 B` 碎包”这一核心疑问，我们在故障板上逐项核查发包路径。

### 快排 `dma-coherent` 与防火墙钩子

```bash
# 1. GMAC0 设备树存在 dma-coherent，硬件缓存一致性开启 -> 排除软件刷 Cache
ls -l /proc/device-tree/ethernet@2a220000/dma-coherent
# -r--r--r-- 1 root root 0 ... dma-coherent

# 2. 未加载 br_netfilter，iptables 仅 7 行空表 -> 排除防火墙过滤开销
sysctl net.bridge.bridge-nf-call-iptables 2>/dev/null
iptables-save 2>/dev/null | wc -l
# 7
```

两项均正常，排除 DMA 同步与防火墙钩子，排查目标唯一收束到**硬件卸载链路**。

### 沿 `eth0 → br0 → eth0.200` 逐层查出卸载断点

先对比物理口 `eth0` 与业务出口 `br0` 的卸载状态：

```text
# ethtool -k eth0 | grep -E "tcp-segmentation|tx-checksumming|rx-checksumming|generic-"
rx-checksumming: on
tx-checksumming: on
tcp-segmentation-offload: on
        tx-tcp-segmentation: on
generic-segmentation-offload: on
generic-receive-offload: on

# ethtool -k br0 | grep -E "tcp-segmentation|tx-checksumming|rx-checksumming|generic-"
rx-checksumming: off [fixed]
tx-checksumming: on
tcp-segmentation-offload: off
        tx-tcp-segmentation: off [requested on]
generic-segmentation-offload: off [requested on]
generic-receive-offload: on
```

这里要特别看懂方括号的含义：`off [fixed]` 代表该虚拟设备类型本身不支持这项特性；而 **`off [requested on]` 表示上层请求打开，但内核检查依赖条件时发现底层不满足，强行将其关闭**。

尝试手动在 `br0` 上开启卸载，内核立刻拒绝，同时暴露出更底层的缺失项 `tx-scatter-gather`（SG）：

```text
# ethtool -K br0 sg on gso on tso on
Actual changes:
tx-scatter-gather: off [requested on]
tx-generic-segmentation: off [requested on]
tx-tcp-segmentation: off [requested on]
Could not change any device features
```

`br0` 下挂的成员口在开篇 `ip link` 中已经看清：无线口 `wlan0 / wlan1` 无 `SG` 属常态，唯一应该向网桥提供 `SG` 的有线口是 **`eth0.200`**。直接查 `eth0.200`：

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

断点清晰浮现：**物理口 `eth0` 卸载全 `on`，到了它的 VLAN 子接口 `eth0.200` 全部变成 `off [requested on]`，进而拖累上层 `br0` 拿不到 `SG / TSO / GSO`**。

顺带解开上文 `br0` 的一处表面反差：虽然 `br0` 显示 `tx-checksumming: on`（Linux 网桥初始化默认保留 `NETIF_F_HW_CSUM`），但报文出桥进入 `eth0.200` 时，内核发送路径 `validate_xmit_skb()` 发现下层无硬件校验和能力，仍会回退到 CPU 软件计算校验和。小核 `cpu2` 因此同时背上了“约 40 倍碎包数量 + 逐包 CPU 软件校验和”两重负载。

### 插曲：为什么“拆掉 `br0` 回到 900Mbps”不能归咎于网桥？

在准备补丁期间，现场还做过一组对照实验——保持中断绑在 `cpu2`，把 `eth0.200` 从 `br0` 摘出，直接把业务 IP 配到 `eth0.200` 上：

```bash
echo 2 > /proc/irq/<IRQ>/smp_affinity_list
ip link set eth0.200 nomaster
ip addr del 192.168.10.2/24 dev br0
ip addr add 192.168.10.2/24 dev eth0.200
```

一测速，双向立刻回到 **900 Mbps**，很容易误判为“Linux 网桥太重，A53 小核带不动 `br0`”。但对照开篇算好的包速率账本，真相非常直白：

把 64KB 硬件 TSO 想成**满载大货车**，1500B 软切包想成**40 辆零担小车**。拆掉 `br0` 后，`eth0.200` 依然既无 TSO 又无硬件校验和，小核只是少过一道网桥 FDB 查表，吃满余量勉强把每秒 `74,500` 个碎包推到 900M；加上 `br0` 多一道关卡便触顶回落到 700M（`58,400 包/秒`）。只要恢复硬件 TSO、让过桥包数从几万次降回 `~1,800 次/秒`，留着 `br0` 同样可以轻松跑满千兆。

## 逆查 Linux 6.1 内核源码：四步闭环所有疑问

手握 `eth0 全 on → eth0.200 全 off [requested on] → br0 拒绝开启 SG/TSO/GSO` 的日志证据链后，再打开内核源码由上往下逆查，四步即可直达根因。

### 从 `ethtool -K` 报错追进 `netdev_fix_features()`

`ethtool -K` 最终会进入 `net/core/dev.c` 中的 `netdev_fix_features()`，内核在此对 `SG` 依赖做了强制约束：

```c
/* TSO requires that SG is present as well. */
if ((features & NETIF_F_ALL_TSO) && !(features & NETIF_F_SG))
    features &= ~NETIF_F_ALL_TSO;

/* Software GSO depends on SG. */
if ((features & NETIF_F_GSO) && !(features & NETIF_F_SG))
    features &= ~NETIF_F_GSO;
```

只要没有 `NETIF_F_SG`，内核就会强制抹掉 `TSO` 和软件 `GSO`，这正是 `br0` 出现 `off [requested on]` 且拒绝手动修改的直接原因。

### 追查 `br0` 的 `SG` 来源：`br_features_recompute()`

继续追到 `net/bridge/br_if.c` 的 `br_features_recompute()`：

```c
mask = features;
features &= ~NETIF_F_ONE_FOR_ALL;   /* 先清除 SG / TSO 等位，再按成员口聚合 */

list_for_each_entry(p, &br->port_list, list) {
    features = netdev_increment_features(features, p->dev->features, mask);
}
```

网桥会先清除 `NETIF_F_ONE_FOR_ALL`（含 `NETIF_F_SG` 与 `NETIF_F_GSO_SOFTWARE`），再对所有成员口取并集。`wlan0 / wlan1` 本身无 `SG`，有线口 `eth0.200` 又丢了 `SG`，聚合结果自然不包含 `NETIF_F_SG`。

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

核心就在第一句——**VLAN 子接口继承硬件卸载时，必须与底层物理网卡的 `real_dev->vlan_features` 取交集**。开篇“收包 900M、发包 700M”的收发不对称悬念至此完全闭环：

- **TX 发包（自上而下）**：由于 `eth0->vlan_features` 缺少 `SG / IP_CSUM / IPV6_CSUM / TSO`，交集过滤后 `eth0.200` 失去全部发送卸载，并级联导致 `br0` 关闭 `TSO / GSO`；
- **RX 收包（自下而上）**：数据包先进入**物理网卡 `eth0`**——在 `stmmac_rx()` 中硬件先完成接收校验和校验（置 `skb->ip_summed = CHECKSUM_UNNECESSARY`），随后在物理口 NAPI 中调用 `napi_gro_receive()` 对 802.1Q 帧完成 GRO 聚合，**之后**才解复用交给 `eth0.200` 和 `br0`。物理口 `eth0` 自身的 `NETIF_F_RXCSUM` 与 `NETIF_F_GRO` 均为 `on`，不受 `vlan_features` 缺失影响（即便 `ethtool -k eth0.200` 显示 `rx-checksumming: off [fixed]` 也不影响收包加速）。

### 回到 `stmmac` 驱动搜 `vlan_features`：定位 `stmmac_dvr_probe()`

在 `drivers/net/ethernet/stmicro/stmmac/` 目录下搜索 `vlan_features`，结果没有任何有效赋值。打开 `stmmac_main.c` 中的 `stmmac_dvr_probe()`：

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

找到漏配 `ndev->vlan_features` 后，**切忌只加一行代码草草收工**。修改网卡硬件卸载前，先核对启动日志中的芯片 IP 版本并检索 Linux mainline 历史：

```text
rk_gmac-dwmac 2a220000.ethernet: User ID: 0x30, Synopsys ID: 0x51
rk_gmac-dwmac 2a220000.ethernet:     DWMAC4/5
rk_gmac-dwmac 2a220000.ethernet: TSO feature enabled
```

`Synopsys ID: 0x51` 对应 **Synopsys DWMAC CORE 5.10a**。检索 Linux 主线提交记录发现：上游早先曾补过 `vlan_features` 却刻意屏蔽了 `NETIF_F_TSO`，直到提交 **`net: stmmac: Enable TSO on VLANs`**（作者 Furong Xu）才揭示并修复该系列 IP（DWMAC 5.10a / 5.20a 与 DWXGMAC 3.20a）的硬件行为约束：

- 若同时启用硬件 VLAN 插入（`stmmac_vlan_insert()` 通过 DMA 描述符插入 Tag）与硬件 TSO 分段，硬件引擎仅给 **第 1 个分片** 保留 802.1Q Tag，**第 2 ~ N 个分片全部丢失 VLAN Tag**；
- 缺少 Tag 的后续分片到达交换机 Trunk 口会被丢弃或错转，表现为小包 `ping` 正常、大流量 TCP 中断。

### 对标上游的完整最小补丁

移植到 Linux 6.1 时需将主线两步合并，在 `drivers/net/ethernet/stmicro/stmmac/stmmac_main.c` 同步改动两处：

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
- **入口调用 `__vlan_hwaccel_push_inside(skb)`**：在计算 `proto_hdr_len` 前把 4 字节 802.1Q 头写入 `skb->data` 并清除 `vlan_present`，使 `skb_tcp_all_headers(skb)` 自动涵盖 VLAN 头且 `stmmac_vlan_insert()` 返回 `false`，TSO 硬件随后把完整的 `Eth + VLAN + IP + TCP` 头复制到每一个分片；
- **网桥内共存无线口依然安全**：`NETIF_F_SG` 与 `NETIF_F_ALL_TSO` 均属 `NETIF_F_ONE_FOR_ALL`，有线口 `eth0.200` 恢复卸载后 `br0` 自动开启全套卸载；发往无 `SG` 的 `wlan0 / wlan1` 的大包则由内核在入无线驱动前自动走软件分段回退。

### 补丁前后全景与硬指标验收

将整条链路的卸载断点、补丁切入点与补丁前后的发包形态汇总在一张全景图中：

![RK3576 VLAN + Bridge 卸载失效断点与补丁前后对比图](/images/rk3576-vlan-bridge-tso-topology.svg)

合入补丁并保持 `br0 -> eth0.200 -> eth0` 拓扑与小核 `cpu2` 中断绑定不变，同步验收 3 项硬指标——`ethtool -k` 恢复全 `on`、`ethtool -S eth0 | grep tx_tso_frames` 压测期间持续增长、`iperf3` 单流及多流均满速：

| 观测维度（中断固定在小核 `cpu2`） | 补丁前 | 补丁后 |
| --- | --- | --- |
| `eth0.200` 卸载状态 | `TX CSUM / SG / TSO / GSO` 全 `off` | 全部恢复 `on` |
| `br0` 卸载状态 | `SG / TSO / GSO` 为 `off [requested on]` | 全部恢复 `on` |
| 发包平均尺寸 & 过桥包速率 | `1,511 B/包`（`706M` 约 `58,400/s`；`900M` 约 `74,500/s`） | `64KB 硬件 TSO`（`900M+` 仅约 `1,800/s`，`tx_tso_frames` 递增） |
| `iperf3` 单流 / 4 流 TX（保留 `br0`） | `706 Mbps` / `563 Mbps` | **单流与多流双向均 `900+ Mbps`** |

## 复盘：排查路线图与可复用自检清单

将这次从基础日志定量分析起步、依次排除收敛到内核源码与上游补丁的全过程整理成一张路线图：

![六步排查推理路线：从基础日志定量分析到内核源码与上游补丁](/images/rk3576-debug-reasoning-chain.svg)

在嵌入式 Linux（网关、工控机、边缘设备）上叠加了 `VLAN`、`Bridge`、`Bonding` 或 `VXLAN` 时，面对“看似硬件算力不足”的吞吐异常，可以直接复用这 4 条排查习惯：

- **先读基础日志做定量算术**：第一时间收集 `ifconfig -a`、`ip link` 与 `iperf3` 输出，看 `errors / dropped / Retr` 排丢包、看 `-P 4` 与 `Cwnd` 判单包开销，用 `TX bytes ÷ TX packets` 换算平均包长与 PPS，几秒就能确认 TSO 是否实际生效；
- **用干净物理口基线切分软硬件边界**：在同款参考平台测出芯片与驱动的真实算力下限，迅速确认瓶颈在硬件算力还是软件转发路径；
- **多层虚拟口逐层核查 `ethtool -k`**：物理口 `on` 不代表上层虚拟口继承成功，盯紧 `off [requested on]` 顺着 `netdev_fix_features()` 向下定位第一个卸载断开的接口边界；
- **改驱动硬件卸载前先查 IP 版本与主线提交**：从 `dmesg` 确认硬件核心 ID 再检索 Linux mainline 历史，提前避开硬件卸载引擎的边界约束。
