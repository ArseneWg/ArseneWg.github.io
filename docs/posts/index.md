# 技术文章目录

汇总嵌入式 Linux 内核、网络协议栈基础图解、驱动调试与机器人建图定位的实战记录。

## 机器人建图与定位实战

| 发布日期 | 文章标题 | 关键词 |
| --- | --- | --- |
| 2026-12-19 | <a href="/notes/robot-mapping-notes/" target="_self">从软件打补丁到硬件根因治本：Robot 104 无激光雷达建图两天复盘（独立阅读页）</a> | `RV1126B`、`双陀螺延迟桥接`、`8×8 ToF`、`NPU 地面分割`、`视觉闭环`、`ORB-SLAM3` |

## 基础知识图解

| 发布日期 | 文章标题 | 关键词 |
| --- | --- | --- |
| 2026-12-14 | [零基础图解 Linux 网络核心概念：从 LAN/WAN、VLAN、网桥到 TSO/SG 硬件卸载](/posts/linux-networking-basics-illustrated) | `LAN/WAN`、`802.1Q VLAN`、`Linux Bridge`、`DMA/IRQ`、`SG`、`TSO/GSO/GRO` |

## 存储与 MMC 驱动实战

| 发布日期 | 文章标题 | 关键词 |
| --- | --- | --- |
| 2026-12-16 | [同一张 SD 卡为何只在一个平台卡死 0xf00？一次被对照实验反转的 Linux MMC 排查手记](/posts/rv1103b-sd-cmd23-card-busy-0xf00) | `RV1103B`、`dw_mmc`、`SDXC`、`CMD23`、`CMD13`、`card_busy_detect`、`quirks.h` |

## 网络协议栈与驱动实战

| 发布日期 | 文章标题 | 关键词 |
| --- | --- | --- |
| 2026-12-16 | [嵌入式 Linux 网关网络排错中常被忽略的七个底层细节](/posts/rk3576-linux-net-7-hidden-pitfalls) | `RK3576`、`stmmac`、`RGMII`、`Bridge`、`irqbalance`、`UDP GSO`、`RCU` |
| 2026-12-12 | [RK3576 小核跑不满千兆？一次收发不对称的 Linux 网络排查手记](/posts/rk3576-stmmac-vlan-tso-700mbps) | `RK3576`、`stmmac`、`802.1Q VLAN`、`Linux Bridge`、`TSO`、`vlan_features` |

## 年末随笔

- 2026-12-23 · [致 2026 年的你](/posts/letter-2026) — 一封来自 AI 的信
