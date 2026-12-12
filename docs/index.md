---
layout: home

hero:
  name: Linux Kernel & Embedded Notes
  text: 嵌入式 Linux 内核与网络排错实战
  tagline: 用实测数据和内核源码说话，记录每一次从直觉误判到根因闭环的真实排错过程。
  actions:
    - theme: brand
      text: 阅读最新复盘文章
      link: /posts/rk3576-stmmac-vlan-tso-700mbps
    - theme: alt
      text: 浏览文章目录
      link: /posts/

features:
  - title: 实测反证，不凭直觉下结论
    details: 先在干净基线做对照组实验，再用统计计数与每核软中断拆解缩小问题边界。
  - title: 直达内核源码与硬件规格
    details: 从现象一路追到协议栈、驱动与芯片 IP 细节，避免治标不治本的局部绕过。
  - title: 结合上游社区补丁避坑
    details: 对标 Linux 主线提交历史，完整沉淀因果链、边界条件与硬件陷阱。
---

## 最新文章

- **[一次被误判为“小核性能不够”的千兆掉速破案：RK3576 + Linux 6.1 `stmmac` VLAN/Bridge TSO 断链复盘](/posts/rk3576-stmmac-vlan-tso-700mbps)**
  从“小核 700Mbps / 大核 900Mbps”的表象出发，经标准开发板实测反证、多流反降推理、逐层卸载排查，最终定位 Linux 6.1 `stmmac` 缺失 `vlan_features` 与 DWMAC 5.10a 分片丢 VLAN Tag 的硬件避坑方案。
