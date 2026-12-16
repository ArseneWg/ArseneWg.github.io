---
title: 嵌入式 Linux 网关网络排错中常被忽略的七个底层细节
description: 在排查 RK3576 千兆网关的吞吐异常与外挂 Switch 链路超时过程中，从 dmesg、ifconfig、ethtool、EVB 实测与 Linux 6.1 内核源码里整理出 7 个极易被忽略的系统级细节，每项均附源码依据、实操修复建议与验证命令。
---

# 嵌入式 Linux 网关网络排错中常被忽略的七个底层细节

在定位 RK3576 千兆网关的[收发不对称吞吐问题](/posts/rk3576-stmmac-vlan-tso-700mbps)以及外挂多口以太网 Switch 的链路异常时，真正拖垮主线的根因往往只有一两个，但把现场的 `dmesg`、`ifconfig -a`、`ip -d link`、`ethtool -k/-S`、EVB 基线数据和 Linux 6.1 源码摊开逐行核对后，还会浮现出一批**平时几乎不会注意、却随时会在量产现场引发连锁反应的底层细节**。

这篇笔记把这 7 个细节单独整理出来。每一项都对应真实的日志与内核源码，并附上可落地的配置/驱动修改建议和验证证据命令，方便在同类嵌入式网关、NVR 或工控设备上做上线前自检。

## 全景分布：七个细节分别藏在协议栈的哪一层

从上层虚拟接口、多核中断调度，一路下探到 GMAC 驱动、RGMII 物理时序与系统启动参数，这 7 个问题恰好横跨嵌入式 Linux 网络栈的四个层面：

![嵌入式 Linux 网关网络栈全景：七个常被忽略的底层细节分布](/images/rk3576-net-7-pitfalls-stack.svg)

## 网卡复位耦合外挂 Switch：一次 TX Timeout 如何波及全网并抹掉现场

### 现象与容易忽略的关联

在外挂多口以太网 Switch（通过 MDIO + 复位 GPIO 挂载在 SoC GMAC 上）的网关或 NVR 设备中，常会同时观察到两个看似矛盾的现象：

- 内核只报了一次 SoC 侧的 `eth0` TX queue timeout，但外挂 Switch 下游接入的**所有 LAN 设备同时掉线**；
- 故障恢复后立刻抓 `ethtool -S eth0`，却发现 `mmc_rx_pause_frames`、`mmc_tx_underflow_error` 等硬件计数全是 `0`，完全看不出超时前到底发生过什么。

### 内核源码与机制剖析

翻看 Linux 6.1 `drivers/net/ethernet/stmicro/stmmac/stmmac_main.c`，标准的 TX 超时恢复路径是：

```c
stmmac_tx_timeout()
  -> stmmac_global_err()        /* 置位 STMMAC_RESET_REQUESTED */
    -> stmmac_reset_subtask()
      -> dev_close(priv->dev);  /* 调用 stmmac_release() */
      -> dev_open(priv->dev, NULL); /* 调用 stmmac_open() */
```

这里暗藏两层连锁效应：

- **MMC 硬件与软件计数在重开时会被整体清零**：`stmmac_open()` 会调用 `stmmac_hw_setup()` → `stmmac_mmc_setup()`（`stmmac_main.c`）：

```c
static void stmmac_mmc_setup(struct stmmac_priv *priv)
{
    unsigned int mode = MMC_CNTRL_RESET_ON_READ | MMC_CNTRL_COUNTER_RESET |
                        MMC_CNTRL_PRESET | MMC_CNTRL_FULL_HALF_PRESET;
    ...
    if (priv->dma_cap.rmon) {
        stmmac_mmc_ctrl(priv, priv->mmcaddr, mode);
        memset(&priv->mmc, 0, sizeof(struct stmmac_counters));
    }
}
```

  也就是说，只要 TX timeout 触发了 adapter reset，**事后再敲 `ethtool -S eth0` 看到的永远是复位之后的新计数**，超时发生前的 Pause 帧、CRC 误码或下溢证据已经被清零。
- **如果 BSP 把 Switch 硬件复位耦合进了 `stmmac_release()` / `stmmac_open()`**：部分外挂 Switch 定制驱动为了图省事，在 `stmmac_release()` 中直接拉低 MDIO/Switch 复位 GPIO，在 `stmmac_open()` 中重新释放并初始化 Switch（部分实现甚至在重初始化失败后触发系统重启）。这会导致**任何一次 MAC 复位——包括 TX timeout、临时 `ip link set eth0 down/up`，甚至调用 `stmmac_change_mtu()` 修改 MTU——都会硬复位整颗 Switch 芯片**，把所有下游端口一并断开。

### 落地建议与验证证据

- **解耦 MAC 软复位与 Switch 硬件复位**：常规 `ndo_stop`（`stmmac_release`）和 `ndo_change_mtu` 仅复位 SoC 侧 GMAC/DMA 引擎，不无条件拉动外部 Switch 的硬件复位引脚；Switch 硬复位只保留在开机初始化或独立的 Switch 失联看门狗恢复路径中。
- **在复位前留存第一现场寄存器快照**：在 `stmmac_tx_timeout()` 调用 `stmmac_global_err()` **之前**，自动打印关键 MAC/DMA/MMC 寄存器（如 `MAC_TX_Flow_Ctrl`、`MAC_RX_Flow_Ctrl`、`MTL_TxQ0_Debug`、`DMA_CH0_Status` 以及复位前的 `mmc_rx_pause_frames`），避免重开后证据归零。
- **验证证据命令**：
  - 修改代码后，在挂有下游终端的实机上执行非破坏性 MTU 切换 `ip link set eth0 mtu 1492 && ip link set eth0 mtu 1500`，同时持续 `ping` 下游设备并观察 `dmesg`——确认 Switch 复位 GPIO 未被拉动、下游链路不闪断；
  - 核查超时日志中寄存器快照时间戳严格早于 `Reset adapter.`。

## RK3576 RGMII 延时配置陷阱：`fixed-link` 下的模式空操作与 `tx_delay = <0x00>` 误区

### 现象与日志证据

在 RK3576 调试外挂 Switch 的 RGMII 接口时，常在启动日志里看到类似记录：

```text
rk_gmac-dwmac 2a220000.ethernet: TX delay(0x21).
rk_gmac-dwmac 2a220000.ethernet: Can not read property: rx_delay.
rk_gmac-dwmac 2a220000.ethernet: set rx_delay to 0xffffffff
rk_gmac-dwmac 2a220000.ethernet: init for RGMII
```

工程中常见的两个做法是：

- 看到 `init for RGMII` 后，仅把 DTS 里的 `phy-mode` 从 `"rgmii"` 改成 `"rgmii-rxid"`，以为修复了 RX 延时模式；
- 想关闭 RK3576 MAC 侧的 TX 延时，于是把 DTS 里改成 `tx_delay = <0x00>;`。

### 内核源码与机制剖析

对照 Linux 6.1 `drivers/net/ethernet/stmicro/stmmac/dwmac-rk.c` 的 RK3576 实现，这两个做法都会踩进源码细节里：

```c
/* 1. 未配置 rx_delay 属性时，驱动赋值为 -1（无符号打印即 0xffffffff） */
ret = of_property_read_u32(dev->of_node, "rx_delay", &value);
if (ret)
    bsp_priv->rx_delay = -1;

/* 2. rk_gmac_powerup() 中 RGMII 与 RGMII_RXID 的分支 */
case PHY_INTERFACE_MODE_RGMII:
    bsp_priv->ops->set_to_rgmii(bsp_priv, bsp_priv->tx_delay, bsp_priv->rx_delay);
    break;
case PHY_INTERFACE_MODE_RGMII_RXID:
    bsp_priv->ops->set_to_rgmii(bsp_priv, bsp_priv->tx_delay, -1);
    break;
```

再看 `DELAY_ENABLE` 宏与 RK3576 IOC 寄存器位定义：

```c
#define DELAY_ENABLE(soc, tx, rx) \
    ((((tx) >= 0) ? soc##_GMAC_TXCLK_DLY_ENABLE : soc##_GMAC_TXCLK_DLY_DISABLE) | \
     (((rx) >= 0) ? soc##_GMAC_RXCLK_DLY_ENABLE : soc##_GMAC_RXCLK_DLY_DISABLE))

#define RK3576_VCCIO0_1_3_IOC_CON2    0x6408  /* GMAC0 m0 (CON3=0x640c 为 m1) */
#define RK3576_VCCIO0_1_3_IOC_CON4    0x6410  /* GMAC1 m0 (CON5=0x6414 为 m1) */
#define RK3576_GMAC_RXCLK_DLY_ENABLE  GRF_BIT(15)
#define RK3576_GMAC_TXCLK_DLY_ENABLE  GRF_BIT(7)
```

源码直接揭示了两条反直觉结论：

- **无 `rx_delay` + `fixed-link` 时，只改 `rgmii` → `rgmii-rxid` 是完全空操作**：既然 DTS 没配 `rx_delay`（`bsp_priv->rx_delay == -1`），两个分支传给 `rk3576_set_to_rgmii()` 的参数完全相同，写进 `VCCIO0_1_3_IOC` 的比特位毫无变化；且 `stmmac` 核心层（`stmmac_check_pcs_mode()`）对四种 `RGMII*` 模式处理一致，而 `fixed-link` 连接外挂 Switch 时没有 Linux PHY 驱动去读取 `phy-mode` 修改 Switch 内部延时。
- **`tx_delay = <0x00>` 并不等于关闭 TX Delay**：`DELAY_ENABLE` 判断条件是 **`(tx) >= 0`**。配成 `tx_delay = <0x00>` 时，`0 >= 0` 为真，驱动依然会置位 **`bit 7 = 1`（开启 Delay Line）**，只是把档位设为 `0x00`（仍引入延时链单元本身的基础插损延时）；只有通过 `/delete-property/ tx_delay` 让 `tx_delay == -1`，才会真正写入 `TXCLK_DLY_DISABLE`（`bit 7 = 0`）旁路延时链。

### 落地建议与验证证据

- **先查清 Switch 寄存器再定 MAC 侧配置**：固定连接外挂 Switch 时，明确哪一侧提供 TX/RX 2ns 时钟延时，避免双边都开或双边都关。
- **彻底关闭 MAC 侧延时必须删属性，不要写 `<0x00>`**：

```c
&gmac0 {
    phy-mode = "rgmii-rxid";
    tx_delay = <0x21>;          /* 需 MAC 提供 TX 延时时填实测眼图/扫窗中值 */
    /delete-property/ rx_delay; /* 真正关闭 MAC RX 延时（bit 15 = 0） */
};
```

- **验证证据命令**：
  - 核对启动日志：`dmesg | grep -E "TX delay|rx_delay|init for RGMII"`；
  - 核对硬件寄存器真实位值（`io -4` 读取 RK3576 `ioc_grf` 对应 `CON2/CON3` 或 `CON4/CON5`，确认 `bit 15` 与 `bit 7` 的使能位以及 `bits [14:8]` / `[6:0]` 档位与预期一致）；
  - 双向满载打流后检查 `ethtool -S eth0 | grep -E "crc_error|align_error|carrier_error|underflow"`，确认全部保持 `0`。

## Linux 网桥 `br0` 的两处隐蔽配置缺陷：`Bcast 0.0.0.0` 与动态 MAC 跳变

### 现象与日志证据

检查嵌入式网关的 `ifconfig -a` 与 `ip -d link` 输出，经常能同时看到下面两处容易被扫过的细节：

```text
br0       Link encap:Ethernet  HWaddr 00:11:22:33:44:55
          inet addr:192.168.10.2  Bcast:0.0.0.0  Mask:255.255.255.0
...
eth0      Link encap:Ethernet  HWaddr 02:00:00:10:00:01
          ... promiscuity 1 allmulti 1
wlan0     Link encap:Ethernet  HWaddr 00:11:22:33:44:55
```

这里暗藏两个相互独立的问题：`br0` 的广播地址是 **`Bcast:0.0.0.0`**，且 `br0` 的 MAC 地址没有使用有线口 `eth0`，而是“借”了无线口 `wlan0` 的 MAC。

### 内核源码与机制剖析

- **为什么 `Bcast` 会变成 `0.0.0.0`，它究竟影响什么？**
  使用 `ip addr add 192.168.10.2/24 dev br0` 配地址时，如果**漏写 `brd +`**，`ip` 工具不会自动填充 `IFA_BROADCAST`，内核中 `ifa->ifa_broadcast` 保持 `0`。
  需要精确区分的是：在 `net/ipv4/fib_frontend.c` 的 `fib_add_ifaddr()` 中，只要前缀长度 `< 31`，内核仍会自动补插一条 `prefix | ~mask`（`192.168.10.255`）的 `RTN_BROADCAST` 本地路由；**真正受损的是通过 `ioctl(SIOCGIFBRDADDR)` 或 `getifaddrs()` 读取网卡广播地址的用户态程序**。翻看 `net/ipv4/devinet.c`：

```c
case SIOCGIFBRDADDR:    /* Get the broadcast address */
    ret = 0;
    sin->sin_addr.s_addr = ifa->ifa_broadcast; /* 直接返回 0.0.0.0 */
    break;
```

  很多嵌入式局域网发现服务（如安防设备探测、ONVIF/私有广播协议、DHCP 辅助工具或 Go/C 网络守护进程）会先调用 `getifaddrs()` 取网口广播地址再 `sendto()`，拿到 `0.0.0.0` 后广播探测直接静默失效。

- **为什么 `br0` 会抢用无线口 MAC，有什么风险？**
  看 `net/bridge/br_stp_if.c` 中的 `br_stp_recalculate_bridge_id()`：

```c
/* user has chosen a value so keep it */
if (br->dev->addr_assign_type == NET_ADDR_SET)
    return false;

list_for_each_entry(p, &br->port_list, list) {
    if (addr == br_mac_zero ||
        memcmp(p->dev->dev_addr, addr, ETH_ALEN) < 0)
        addr = p->dev->dev_addr;
}
```

  只要用户没有显式指定过 `br0` 的 MAC（`addr_assign_type != NET_ADDR_SET`），Linux 网桥就会**自动挑选所有成员口中字典序最小的 MAC**。如果 `eth0` 未烧录固定 MAC、由内核随机生成了本地管理 MAC（首字节 bit 1 为 1，如 `02:...` / `22:...`），而无线口 `wlan0` 的厂商 OUI 首字节更小（如 `00:...`），`br0` 就会采用 `wlan0` 的 MAC。
  风险在于：**一旦开机时无线驱动初始化晚于有线口，或者运行期重启/重载 Wi-Fi 接口，`br0` 的 MAC 地址会在有线 MAC 和无线 MAC 之间突然跳变**，导致上游交换机 FDB 转发表与局域网对端的 ARP 缓存失效，出现数十秒到数分钟的断网黑洞。此外，物理口加入网桥后会进入 `promiscuity 1 allmulti 1`（`device eth0 entered promiscuous mode`），在广播/未知单播较多的二层网络里会额外消耗主机 CPU。

### 落地建议与验证证据

- **静态配 IP 一律带 `brd +`**：

```bash
ip addr add 192.168.10.2/24 brd + dev br0
```

- **为物理网卡烧录固定合法 MAC，并在建桥时显式锁死 `br0` MAC**：

```bash
ip link set dev br0 address 02:00:00:10:00:01
```

- **验证证据命令**：
  - `ip -4 addr show br0` 确认输出包含 `brd 192.168.10.255`；
  - `cat /sys/class/net/br0/addr_assign_type` 确认返回 `3`（即 `NET_ADDR_SET`，表示网桥 MAC 已锁定，不再随成员口增删变化）；
  - 实测执行一次 `ip link set wlan0 down && ip link set wlan0 nomaster && ip link set wlan0 master br0`，核对 `cat /sys/class/net/br0/address` 全程保持不变。

## 单队列小核上的反直觉调度：为什么“中断与业务同核”反而更差

### 现象与实测证据

在干净的 RK3576 标准 EVB（单队列千兆 PHY、硬件 TSO 开启、`dma-coherent` 正常，停用 `irqbalance`，全核与 DMC 锁满频）上，把网卡中断固定到 A53 小核 `cpu2`，只改变 `iperf` 发包进程绑定的核心，测得 4 组极其清晰的对照数据：

| 压测进程绑定（中断固定 `cpu2`） | TX 吞吐 | `cpu2` 软中断 `si` | `cpu2` `tx_si` 次数 | 系统 `/proc/net/snmp` `RetransSegs` 增量 |
| --- | --- | --- | --- | --- |
| 不绑（调度器落 `cpu0`） | `940 Mbps` | `8.8%` | `8,922` | `0` |
| **同核绑定（`taskset -c 2`）** | `940 Mbps` | **`12.4%`（+46%）** | **`7,441`** | **`+79`** |
| **同簇错核（`taskset -c 3`）** | `940 Mbps` | **`8.5%`** | `9,309` | **`0`** |
| 跨簇大核（`taskset -c 4`） | `940 Mbps` | `8.3%` | `9,145` | `0` |

反直觉之处在于：同核绑定时 `cpu2` 总占用只有 **`16.7%`**（**83% 依然空闲**），绝不是算力耗尽；但仅仅因为压测进程和网卡中断落在同一颗 A53 小核上，`cpu2` 的软中断占比就凭空上涨了 **46%**（`8.5% → 12.4%`），且全系统 10 组测试里唯有同核这一组在 `/proc/net/snmp` 出现了 **`+79` 次 `RetransSegs`**（注：该次 `iperf` 自身 socket `Rtry` 显示为 `0`，说明重传分布在同物理链路的并发 TCP 流量或挥手控制段中，而其余 9 组系统全局重传增量为严格 `0`）。

### 机制剖析

很多人习惯把网络进程和网卡中断绑在同一颗核上，期待提高 L1 Cache 命中率。但在单队列嵌入式小核上，这套直觉往往适得其反：

- 发包线程在 `cpu2` 上连续执行 `send()` 突发灌包时，硬中断到达触发的 `NET_RX` NAPI（负责收对端 ACK 并调用 `stmmac_tx_clean()` 释放 TX 描述符）与发包线程在**同一颗单发射/窄流水线小核上互相抢占执行时间片与 L1 缓存**；
- 同核抢占一方面抬高软中断执行耗时（`si` 从 `8.5%` 涨到 `12.4%`），另一方面拉大发送突发与 ACK 响应抖动，容易在交换机/路由器浅缓冲上造成瞬时 micro-burst 丢包重传；
- 反观**同簇错核**（中断在 `cpu2`，发包进程在同簇的 `cpu3`）：两颗 A53 共享同一块 **512KB L2 Cache**（避免跨簇 CCI/DSU 缓存搬运），同时硬件中断/NAPI 与用户态发包并行推进、互不抢占流水线，软中断最低且零重传。

### 落地建议与验证证据

- **优先“同簇错核”，避开“同核硬绑”**：在 RK3576 等异构多核 SoC 上，若把千兆网口中断放在小核簇（如 `cpu2`），高吞吐网络服务进程应优先亲和到同簇相邻核（如 `cpu3`）或大核簇，不要与网卡中断绑在同一颗小核上。
- **验证证据命令**：停用 `irqbalance` 后，固定中断到 `cpu2`，分别在 `taskset -c 2` 与 `taskset -c 3` 下运行 5~10 秒压测，同步采样 `/proc/stat` 的 `si` 占比、`/proc/softirqs` 的 `NET_RX`/`NET_TX` 增量及 `/proc/net/snmp` 的 `RetransSegs` 差值做定量对比。

## 名义多队列与真实单队列：`stmmac` 队列限制、缺失 Cache 拓扑与 `irqbalance` 漂移

### 现象与日志证据

在多个 RK3576 设备上同时能观察到三段看似不起眼的输出：

```text
# 1. ip -d link show eth0
2: eth0: ... qdisc mq ... numtxqueues 8 numrxqueues 8

# 2. dmesg 启动日志（较早内核/未配 cache 节点的 DTS）
cacheinfo: Unable to detect cache hierarchy for CPU 0
...
cacheinfo: Unable to detect cache hierarchy for CPU 7

# 3. 后台进程
/usr/sbin/irqbalance --policyscript=/etc/irqbalance.d
```

把这三条拼在一起，就能解释为什么同一台设备在不同重启后，测速有时能到 900M、有时莫名其妙掉到 700M。

### 内核源码与机制剖析

- **名义 8 队列，实际单队列**：`stmmac_dvr_probe()` 创建 `net_device` 时按 `MTL_MAX_TX_QUEUES = 8` 申请上限，所以 `ip -d link` 显示 `numtxqueues 8 numrxqueues 8`；但 `rk3576.dtsi` 实际配置的是 `snps,rx-queues-to-use = <1>` 和 `snps,tx-queues-to-use = <1>`，`stmmac_open()` 通过 `netif_set_real_num_*_queues()` 将生效队列收窄为 `1`，整个网口只有 **1 个硬件队列和 1 个中断号**。
- **即便在 DTS 开启多队列，`stmmac` 仍把全部 TSO/USO 锁在 Queue 0**：很多人以为改 DTS 开多队列就能把 TCP 发包散到多核，但查看 `stmmac_main.c` 中的 `stmmac_select_queue()` 会发现一段明确注释：

```c
if (gso & (SKB_GSO_TCPV4 | SKB_GSO_TCPV6 | SKB_GSO_UDP_L4)) {
    /*
     * There is no way to determine the number of TSO/USO
     * capable Queues. Let's use always the Queue 0
     * because if TSO/USO is supported then at least this
     * one will be capable.
     */
    return 0;
}
```

  这意味着在 `stmmac` 驱动中，所有开启 TSO/USO 的主流 TCP/UDP 大流都会强制汇聚到 `Queue 0`，单纯在 DTS 里增加队列数无法分摊单流 TSO 中断。
- **缺 Cache 拓扑叠加默认 `irqbalance`**：在较早版本的 DTS 中若未定义 `next-level-cache` 与 L2 Cache 节点，`drivers/base/cacheinfo.c` 会输出 `Unable to detect cache hierarchy`。此时常驻后台的 `irqbalance` 既不知道大小核的 Cache 共享边界，也不知道哪颗核正承载 20% 的后台业务，会把这唯一一颗 GMAC 中断在 A53 和 A72 之间随意迁移；如果在做基准测试时再顺手漏锁 `policy0` 或 `policy4` 调频策略，测试结果就会剧烈波动。

### 落地建议与验证证据

- **查真实生效队列看 `ethtool -l` 和 `/proc/interrupts`，别被 `ip -d link` 的 `8` 误导**。
- **补全设备树 CPU Cache 拓扑节点**（参考较新 SDK 的 `rk3576.dtsi`，为 `cpu0~3` 关联 `l2_cache_l`、`cpu4~7` 关联 `l2_cache_b`），让内核调度器与 `irqbalance` 感知真实簇边界。
- **对核心业务网卡显式固化中断亲和性**：在 `/etc/irqbalance.d` 策略脚本中对 GMAC IRQ 使用 `--banirq` 排除自动迁移，并在开机脚本中将单队列网卡中断固定到负载可控的指定核心；性能压测前统一通过脚本锁齐 `policy0` + `policy4` + `dmc` 并停用 `irqbalance`。
- **验证证据命令**：
  - `ls /sys/devices/system/cpu/cpu0/cache/` 确认存在 `index0 / index1 / index2` 且 `dmesg | grep cacheinfo` 无报错；
  - `ethtool -l eth0` 与 `grep eth0 /proc/interrupts` 确认真实生效队列与中断归属核在连续压测 60 秒内不漂移。

## `SG` 与 `TSO` 全关时 `tx-udp-segmentation` 为何仍开启：容易遗漏的 UDP GSO over VLAN 风险

### 现象与日志证据

在排查 VLAN 子接口卸载失效时，查看 `ethtool -k eth0.200`（以及上层 `br0`），底部会出现两行颇具迷惑性的输出：

```text
scatter-gather: off
        tx-scatter-gather: off [requested on]
tcp-segmentation-offload: off
        tx-tcp-segmentation: off [requested on]
generic-segmentation-offload: off [requested on]
...
tx-sctp-segmentation: on
tx-udp-segmentation: on
```

既然 `SG`、`TSO` 和 `GSO` 都已经被内核强行关掉了，为什么 `tx-udp-segmentation`（即 UDP L4 分段卸载，USO）竟然还是 `on`？

### 内核源码与机制剖析

把三处内核源码连起来看就能完全讲清：

- **`vlan_dev_fix_features()` 强行保留了 `NETIF_F_GSO_SOFTWARE`**：在 `include/linux/netdev_features.h` 中，`NETIF_F_GSO_SOFTWARE` 的定义包含了 `NETIF_F_GSO_UDP_L4` 与 `NETIF_F_GSO_SCTP`；
- **`netdev_fix_features()`（`net/core/dev.c`）没有对 `UDP_L4` 校验 `NETIF_F_SG`**：当 `NETIF_F_SG` 为 `0` 时，内核只清除了 `NETIF_F_ALL_TSO` 和 `NETIF_F_GSO`，留下了 `NETIF_F_GSO_UDP_L4` 与 `NETIF_F_GSO_SCTP`；
- **补上 `vlan_features` 后，UDP 大包同样走 `stmmac_tso_xmit()`**：查看 `stmmac_main.c`，在 GMAC4/5 硬件上 `stmmac_dvr_probe()` 默认开启了 `NETIF_F_GSO_UDP_L4`，发送入口 `stmmac_xmit()` 会把 `SKB_GSO_UDP_L4` 直接送进 `stmmac_tso_xmit()`：

```c
if (skb_is_gso(skb) && priv->tso) {
    if (gso & (SKB_GSO_TCPV4 | SKB_GSO_TCPV6))
        return stmmac_tso_xmit(skb, dev);
    if (priv->plat->has_gmac4 && (gso & SKB_GSO_UDP_L4))
        return stmmac_tso_xmit(skb, dev);
}
```

这揭示了一个**移植补丁时极易踩中的隐蔽边界**：在 Synopsys DWMAC 5.10a / 5.20a 上，修复 VLAN + TSO 丢 Tag 问题时，必须把 `__vlan_hwaccel_push_inside(skb)` 放在 `stmmac_tso_xmit()` 函数顶部——**在 `if (gso_type & SKB_GSO_UDP_L4)` 计算协议头长度之前**。如果开发者误以为只需处理 TCP、把 `push_inside` 写进了 `else`（TCP 分支），那么日后业务升级到 QUIC 或开启 `UDP_SEGMENT` 推送视频流时，UDP 分片照样会在第 2~N 个分片丢失 802.1Q VLAN Tag。

### 落地建议与验证证据

- **补丁位置必须覆盖 `SKB_GSO_UDP_L4` 与 TCP 双路径**：严格对标 Linux 上游补丁 `net: stmmac: Enable TSO on VLANs`，在 `stmmac_tso_xmit()` 开头统一展开硬件加速 VLAN Tag，使后续 `skb_transport_offset(skb)`（UDP）与 `skb_tcp_all_headers(skb)`（TCP）自动计入 4 字节 802.1Q 头。
- **验证证据命令**：
  - 除常规 `iperf3` TCP 压测外，在 VLAN 接口上使用内核自带 `tools/testing/selftests/net/udpgso_bench_tx`（`-S 1472` 开启 `UDP_SEGMENT`）发送大包；
  - 在对端抓包 `tcpdump -nn -e -i <peer_if> vlan and udp`，逐包核对每个 1472B UDP 分片的二层头均完整携带正确的 `vlan 200` 标签且无丢包。

## 启动日志里的三处隐性底噪：激进 RCU 参数、多余 `phy` 节点与缺少 IGMP Querier

在分析完整 `dmesg` 和 `net` 状态快照时，还有三处长期存在、平时不报错但持续拖累体验的底层配置债务：

### 现象与日志证据

```text
# 1. 内核命令行：全局加急 RCU + 全核卸载 RCU 回调 + 非法注释字符串
Kernel command line: ... rcupdate.rcu_expedited=1 rcu_nocbs=all #-08/24/2026 ...
Unknown kernel command line parameters "#-08/24/2026 ...", will be passed to user space.

# 2. 外挂 Switch 场景下残留无效 phy@0 扫描，线性阻塞开机 2.53 秒
[    1.229446] rk_gmac-dwmac 2a220000.ethernet: Will assert reset eth%d.
[    2.636549] rk_gmac-dwmac 2a220000.ethernet: Will deassert reset eth%d.
[    3.764548] mdio_bus stmmac-0: phy@0 has invalid PHY address

# 3. br0 开启组播侦听但无 Querier，对应 Switch 空闲端口持续累积过滤丢包
br0: ... mcast_snooping 1 ... mcast_querier 0
Switch PORT_1 / PORT_2 / PORT_3: ingress_egress_filter_drop 2816 (各空闲口完全一致)
```

> 顺带一提：在同一份 4GB 内存的启动日志里还能看到 `software IO TLB: mapped ... (64MB)`。这**并不是**无用浪费——因为内存布局为 `DMA [0x40200000-0xffffffff]` + `Normal [0x100000000-0x13fffffff]`，有 1GB 内存落在 4GB 地址空间之上；尽管 GMAC 支持 40-bit DMA，但片上其他 32-bit DMA 外设访问高端内存仍依赖 SWIOTLB，不可盲目关闭。

### 机制剖析

- **激进 RCU 参数带来额外 IPI 与线程唤醒**：`rcupdate.rcu_expedited=1` 会让每次同步 RCU 宽限期都向所有核心群发 IPI（核间中断）强行催促，在网络配置变更或高频短生命周期事件下增加吞吐抖动；`rcu_nocbs=all` 则将全部 8 个核的 RCU 回调卸载到独立内核线程，更适合硬实时 CPU 隔离场景，在通用网关上往往增加不必要的上下文切换。而把 `#-日期` 注释误拼进 `bootargs` 会被内核原样透传给 `init` 用户空间。
- **多余 `phy@0` 节点白白拖慢启动**：`fixed-link` 连接外挂 Switch 时，若 DTS 的 `mdio` 子节点下仍留着无效的 `phy@0`，`stmmac_mdio_register()` 会串行执行复位延时与无效地址扫描，仅此处就吃掉约 **2.5 秒**启动时间。
- **`mcast_snooping=1` 却缺 IGMP Querier**：Linux 网桥默认开启 `mcast_snooping=1` 但 `mcast_querier=0`。如果局域网里没有独立的路由器充当 IGMP Querier，网桥无法定期刷新组播成员表（`br_multicast_querier_exists()` 为假），组播流量只能退化为向端口泛洪，持续推高外挂 Switch 端口的过滤丢包计数。

### 落地建议与验证证据

- **清理 `bootargs` 并按需评估 RCU 参数**：剔除非法注释字符；非硬实时隔离产品建议去掉全局 `rcupdate.rcu_expedited=1` 与 `rcu_nocbs=all`，对比去掉前后 `/proc/interrupts` 中的 `Rescheduling` / `Function call` IPI 增量以及满载网络尾延迟。
- **精简 `fixed-link` 的 MDIO 节点**：移除无物理 PHY 对应的占位 `phy@0` 子节点，并按芯片手册精简复位脉宽与稳定等待时间，通过 `dmesg` 时间戳验证 `rk_gmac-dwmac` probe 耗时从 `2.5s+` 降回百毫秒级。
- **按组网角色显式配置 `multicast_querier`**：当设备自身就是局域网核心网关且外部无 IGMP Querier 时，开启网桥查询器：

```bash
echo 1 > /sys/class/net/br0/bridge/multicast_querier
```

  随后通过 `bridge mdb show` 观察组播转发表项建立，并对比开启前后 Switch 空闲口 `ingress_egress_filter_drop` 的增长速率是否归零。

## 速查清单：上线前可直接执行的七项核验命令

把以上 7 个检查点浓缩成一份上线前 3 分钟就能跑完的命令行清单：

| 核验维度 | 一键核查命令 | 预期健康特征 |
| --- | --- | --- |
| **复位隔离与现场留存** | `ip link set eth0 mtu 1492 && ip link set eth0 mtu 1500` | Switch 下游不断链；超时处理在 reset 前已 dump 寄存器 |
| **RGMII 延时真实位值** | `dmesg \| grep -E "delay\|init for RGMII"` + `io -4` 读 IOC | 关延时已用 `/delete-property/`（bit7/15=0），CRC 误码为 0 |
| **网桥广播与固定 MAC** | `ip -4 addr show br0; cat /sys/class/net/br0/addr_assign_type` | 明确显示 `brd x.x.x.255`；`addr_assign_type` 为 `3` |
| **小核中断与业务错核** | 对比 `taskset` 同核 vs 同簇错核的 `/proc/stat` `si` 与 `RetransSegs` | 业务进程与单队列网卡中断不同核，低 `si` 且零重传 |
| **队列、拓扑与中断稳定** | `ethtool -l eth0; ls /sys/devices/system/cpu/cpu0/cache/; grep eth0 /proc/interrupts` | Cache 拓扑无报错；GMAC 中断固定，不被 `irqbalance` 漂移 |
| **VLAN 上 TCP/UDP 卸载** | `ethtool -k eth0.200` + `udpgso_bench_tx` + `tcpdump -e vlan` | `SG/TSO/USO` 全 `on`，TCP/UDP 所有分片均携带完整 VLAN Tag |
| **启动底噪与组播泛洪** | `cat /proc/cmdline; dmesg \| grep mdio_bus; bridge mdb show` | `cmdline` 无脏参数，无 `invalid PHY address`，无异常组播泛洪 |

如果你也在做 RK3576 或其他 ARM64 嵌入式 Linux 网关开发，欢迎结合上一篇[《RK3576 小核跑不满千兆？一次收发不对称的 Linux 网络排查手记》](/posts/rk3576-stmmac-vlan-tso-700mbps)与[《零基础图解 Linux 网络核心概念》](/posts/linux-networking-basics-illustrated)一起对照排查。
