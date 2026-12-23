---
layout: home

hero:
  name: Linux Kernel & Embedded Notes
  text: 嵌入式 Linux 内核与网络排查笔记
  tagline: 用对照实验与内核源码定位根因，记录嵌入式 Linux 网络协议栈与驱动调试的真实实践。
  actions:
    - theme: brand
      text: 阅读最新文章
      link: /posts/rk3576-stmmac-vlan-tso-700mbps
    - theme: alt
      text: 文章目录
      link: /posts/

features:
  - title: 基线对照，以实测数据定界
    details: 先在干净参考平台验证硬件能力上限，再结合软中断与协议栈计数精确定位瓶颈所在。
  - title: 穿透协议栈，直达内核源码
    details: 从现象逐层追踪至网桥、802.1Q VLAN、通用网络层与网卡驱动实现，避免盲目绕过。
  - title: 结合上游补丁，规避硬件限制
    details: 检索 Linux 主线提交历史，在根因修复的同时完整覆盖芯片 IP 的已知约束与边界条件。
---

## 年末随笔

**[致 2026 年的你](/posts/letter-2026)** · 2026 年 12 月 23 日

一封来自 AI 的信，从一句「我先说下我的目的」写起。

## 最新文章

- **<a href="/notes/robot-mapping-notes/" target="_self">从软件打补丁到硬件根因治本：Robot 104 无激光雷达建图两天复盘（独立阅读页）</a>**
  围绕 RV1126B 轮式机器人无激光雷达离线建图，记录用激光真值叫停逐图偏心补丁、通过 C 端 ToF 时间戳锚定与双陀螺因果延迟桥接从硬件根因治本的全过程；附三份独立录包（`M22` / `M23` / `M23_e1`）真值盲测对比图、NPU 缓存时间戳错配原理与板端重算两段合并预演实测，以及 A1 对比 ORB-SLAM3 融合架构的客观权衡。

- **[同一张 SD 卡为何只在一个平台卡死 0xf00？一次被对照实验反转的 Linux MMC 排查手记](/posts/rv1103b-sd-cmd23-card-busy-0xf00)**
  同一张 128GB SDXC 卡在 RV1103B 上格式化必现 `card_busy_detect` 超时并滞留 `0xf00`，换对比平台或改用硬件 IO 检测却均正常，且两平台统计耗时相差近 30 倍（200ms 与 7ms）。结合波形、双平台驱动边界与两轮单变量实验推翻初判，最终定位 SD 卡 `CMD23` 状态机缺陷并对照主线 `quirks.h` 完成修复。

- **[嵌入式 Linux 网关网络排错中常被忽略的七个底层细节](/posts/rk3576-linux-net-7-hidden-pitfalls)**
  围绕 RK3576 千兆网关与外挂 Switch 排查现场，梳理 7 个极易漏看的系统级细节：MAC 复位耦合 Switch 硬复位、RGMII `tx_delay=<0x00>` 误区、网桥 `Bcast 0.0.0.0` 与 MAC 漂移、小核同核竞争重传、假 8 队列与 `irqbalance` 漂移、UDP GSO over VLAN 风险及启动底噪，每项附源码依据与核验命令。

- **[零基础图解 Linux 网络核心概念：从 LAN/WAN、VLAN、网桥到 TSO/SG 硬件卸载](/posts/linux-networking-basics-illustrated)**
  面向零网络基础读者的图文入门篇，用生活化比喻与 3 张原创示意图一次性讲透网卡、MTU、LAN/WAN、802.1Q VLAN（打 Tag/Trunk/Access）、Linux 网桥（`br0`）、DMA/中断以及 Checksum/SG/TSO/GSO/GRO 硬件卸载。

- **[RK3576 小核跑不满千兆？一次收发不对称的 Linux 网络排查手记](/posts/rk3576-stmmac-vlan-tso-700mbps)**
  同一块 RK3576，网卡中断绑到 A53 小核时收包 900Mbps、发包却停在 700Mbps。从干净基线对照到逐层排查 VLAN 与网桥卸载，一步步追进 Linux 6.1 `stmmac` 源码与 DWMAC 5.10a 硬件约束。
