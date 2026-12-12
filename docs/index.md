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

## 最新文章

- **[RK3576 + Linux 6.1 千兆发包受限于 700Mbps 排查：`stmmac` 缺失 `vlan_features` 导致 VLAN/Bridge TSO 级联失效](/posts/rk3576-stmmac-vlan-tso-700mbps)**
  从“小核 700Mbps / 大核 900Mbps”的误判出发，通过标准开发板基线对照、多流并发测试与逐层卸载排查，定位 Linux 6.1 `stmmac` 缺失 `vlan_features` 及 DWMAC 5.10a 硬件 VLAN TSO 限制并完成修复。
