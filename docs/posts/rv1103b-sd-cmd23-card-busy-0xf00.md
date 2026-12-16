---
title: 同一张 SD 卡为何只在一个平台卡死 0xf00？一次被对照实验反转的 Linux MMC 排查手记
description: 一张 128GB SDXC 卡在 RV1103B（Linux 5.10）上格式化必定触发 card_busy_detect 超时并卡在 0xf00，换用对比平台或改用硬件 IO 检测却均正常，且两平台统计耗时相差近 30 倍（200ms 与 7ms）。本文按一线排错顺序，结合日志、示波器波形、双平台驱动边界与两轮单变量对照实验，记录从最初推测被证伪到最终定位 SD 卡 CMD23 状态机固件缺陷并结合内核 quirks.h 闭环修复的全过程。
---

# 同一张 SD 卡为何只在一个平台卡死 0xf00？一次被对照实验反转的 Linux MMC 排查手记

最近遇到一个表面上自相矛盾的嵌入式存储问题：在一台基于 RV1103B（单核 Cortex-A7，Linux 5.10.240，`dw_mmc` 控制器）的 IPC 设备上，对某张 128GB SDXC 卡执行格式化时，驱动必定在 `card_busy_detect()` 报超时失败，打印卡状态 `status: 0xf00`——哪怕把超时上限从 2 秒放宽到 10 秒，结果依然不变。

按常理很容易把锅直接推给“SD 卡损坏”或“主控时钟不稳定”，但紧接着拿到的三组对照结果把这两种直觉全都否定了：

- **同平台换卡**：在同一台 RV1103B、同一套固件下，多款主流品牌卡乃至同型号另一张正常卡反复格式化均无异常；
- **同平台换检测方式**：在这张问题卡上，把 `card_busy_detect()` 从 `CMD13` 轮询切回 SDK 原厂的硬件 IO（读 `DAT0` 引脚）检测后，连续格式化 **200 次全部通过**，但实测最大忙等待耗时约 **200ms**；
- **换平台跑同路径**：把同一张问题卡插到另一款嵌入式 IPC 对比平台上，该平台核心层同样使用 `CMD13` 轮询，但每次格式化都顺利通过，且 `card_busy_detect()` 统计的最大耗时只有 **7ms**。

这就引出了两个绕不开的疑问：

- 同样是 `CMD13` 轮询，为什么这张卡在 RV1103B 上必现 `0xf00` 超时，在对比平台上却完全正常，且 RV1103B 改用 `DAT0` 硬件 IO 后也能连续通过 200 次？
- 即使恢复硬件 IO 检测，为什么 RV1103B 测出约 200ms，而对比平台只有 7ms？这 200ms 是否潜藏着写性能瓶颈或超时风险？

本文按真实排查顺序，记录从现场日志、示波器波形与驱动源码切入，先提出一个看似自洽的假设、再通过单变量对照实验亲手推翻它，最终锁定真正根因并对照 Linux 主线完成修复的完整过程。

## 现场背景与基础日志

先交待清楚软硬件环境、历史代码改动以及采集到的原始故障日志。

### 硬件连接与两种写后忙检测路径

故障平台是单核 ARM Cortex-A7 的 RV1103B，SD 卡槽接在 `dw_mmc` 控制器（`20d20000.mmc`）上，工作在 3.3V High Speed 4-bit 模式，实测总线时钟 `49.5 MHz`。

在 Linux MMC 块设备驱动（`drivers/mmc/core/block.c`）中，每次向 SD 卡写完数据后，内核都会调用 `card_busy_detect()` 等待卡完成内部 Flash 编程并退出忙状态。Rockchip Linux 5.10 SDK 为该函数提供了两条分支（源自提交 `b256a98dd15b8`，用于在重 I/O 场景避免 `CMD13` 产生密集命令中断）：

- **路径 A（SDK 原厂硬件 IO 检测）**：调用主控回调 `card->host->ops->card_busy()` 直接读取控制器 `STATUS` 寄存器 bit 9（反映物理 `DAT0` 引脚电平）；若为忙，则 `usleep_range(100, 150)` 休眠让出 CPU，忙期间总线上不发 `CMD13`；
- **路径 B（标准 `CMD13` 轮询）**：在 `do-while` 循环中连续调用 `__mmc_send_status()` 经 `SDCMD` 发送 `CMD13`（`SEND_STATUS`），读取卡返回的 32 位 R1 状态字，并用 `mmc_ready_for_data(status)` 判定是否就绪。

早期项目由于未开启高精度定时器（`hrtimer`），`usleep_range(100, 150)` 退化为较粗的 tick 休眠，拖慢了格式化速度；当时为了绕过该问题，业务分支把路径 A 注释掉，固定走路径 B，并将超时上限人为截断在 2 秒。后来机型补开了 `hrtimer`，这段改动却一直保留了下来。

为了定位本次故障，我们在 `card_busy_detect()` 中取消了 2 秒截断（恢复使用入参 `timeout_ms`），并在函数出入口增加了 `ktime_us_delta()` 耗时打点，超时后额外加了一段 `msleep(60000)` 以便观察长时间静默后的卡状态变化：

```c
static int card_busy_detect(struct mmc_card *card, unsigned int timeout_ms,
                            u32 *resp_errs)
{
    unsigned long timeout = jiffies + msecs_to_jiffies(timeout_ms);
    int err = 0;
    u32 status;
    ktime_t start = ktime_get();

    do {
        bool done = time_after(jiffies, timeout);

        /* 历史改动：注释掉硬件 IO (card_busy) 检测，固定通过 CMD13 轮询 */
        err = __mmc_send_status(card, &status, 5);
        if (err) {
            dev_err(mmc_dev(card->host), "error %d requesting status\n", err);
            return err;
        }
        if (resp_errs)
            *resp_errs |= status;

        if (done) {
            dev_err(mmc_dev(card->host),
                    "Card stuck in wrong state! %s status: %#x\n",
                    __func__, status);
            dev_info(mmc_dev(card->host),
                     "%s: TIMEOUT elapsed %llu us, status=%#x, timeout_ms=%u\n",
                     __func__, (unsigned long long)ktime_us_delta(ktime_get(), start),
                     status, timeout_ms);
            msleep(60000);
            return -ETIMEDOUT;
        }
    } while (!mmc_ready_for_data(status));

    dev_info(mmc_dev(card->host),
             "%s: OK elapsed %llu us, status=%#x, timeout_ms=%u\n",
             __func__, (unsigned long long)ktime_us_delta(ktime_get(), start),
             status, timeout_ms);
    return err;
}
```

把硬件连线、控制器寄存器、SD 4-bit 物理总线以及上述两条检测路径整理成一张现场拓扑图：

![RV1103B SD 卡写后忙检测硬件拓扑与两种轮询路径](/images/rv1103b-sd-busy-paths.svg)

### 故障复现原始日志节选

用问题卡触发一次完整格式化，核心串口日志如下（省略重复刷屏行）：

```text
[  209.083704] mmc_host mmc0: Bus speed (slot 0) = 49500000Hz (slot req 50000000Hz, actual 49500000HZ div = 0)
[  209.083811] mmc0: new high speed SDXC card at address 59b4
[  209.085526] mmcblk0: mmc0:59b4 USD00 118 GiB
...
# 正常写入持续进行，共成功完成 924 次 card_busy_detect，均返回 status=0x900
[  223.140088] dwmmc_rockchip 20d20000.mmc: card_busy_detect: OK elapsed 80339 us, status=0x900, timeout_ms=10000
[  223.899444] dwmmc_rockchip 20d20000.mmc: card_busy_detect: OK elapsed 179064 us, status=0x900, timeout_ms=10000
[  224.526103] dwmmc_rockchip 20d20000.mmc: card_busy_detect: OK elapsed 170407 us, status=0x900, timeout_ms=10000
...
[  225.480585] dwmmc_rockchip 20d20000.mmc: card_busy_detect: OK elapsed 454 us, status=0x900, timeout_ms=10000
# 此后 10 秒内大量用户态 ISP/AIQ 与音频告警刷屏
ANALYZER:E:cid:0, fid:3142, no free aiq params buffer!
CAMGROUP:E:camgroup result map overflow:6, first_id: 3110
card: hw:0,0: overrun
[  235.482435] dwmmc_rockchip 20d20000.mmc: Card stuck in wrong state! card_busy_detect status: 0xf00
[  235.482458] dwmmc_rockchip 20d20000.mmc: card_busy_detect: TIMEOUT elapsed 10000103 us, status=0xf00, timeout_ms=10000
# 经过 msleep(60000) 静默 60 秒后，进入 mmc_blk_fix_state() 补发 CMD12，再等 3 秒依然超时
[  299.031475] dwmmc_rockchip 20d20000.mmc: Card stuck in wrong state! card_busy_detect status: 0xf00
[  299.031510] dwmmc_rockchip 20d20000.mmc: card_busy_detect: TIMEOUT elapsed 3000952 us, status=0xf00, timeout_ms=3000
# 再经过 60 秒后触发 mmc_blk_reset() 掉电重初始化（400kHz -> 49.5MHz），卡立刻恢复
[  361.786684] mmc_host mmc0: Bus speed (slot 0) = 400000Hz (slot req 400000Hz, actual 400000HZ div = 0)
[  362.087565] mmc_host mmc0: Bus speed (slot 0) = 49500000Hz (slot req 50000000Hz, actual 49500000HZ div = 0)
[  362.141159] dwmmc_rockchip 20d20000.mmc: card_busy_detect: OK elapsed 53273 us, status=0x900, timeout_ms=10000
```

复位恢复后，继续写入仅约 45 次，在 `[372.203471]` 又精准复现了一轮一模一样的 `10s (0xf00) -> 60s 静默 -> CMD12 + 3s (0xf00) -> 掉电复位` 循环，最终导致格式化失败。

::: details 展开速查：SD R1 Card Status 关键状态位（0x900 / 0xe00 / 0xf00 / 0xc00 含义）

按 SD 物理层规范（Part 1, Table 4-42），`CMD13` 返回的 32 位 R1 状态字中与忙等待直接相关的是 **bits `[12:9]`（`CURRENT_STATE`）** 与 **bit `8`（`READY_FOR_DATA`）**：

| R1 状态字 | `CURRENT_STATE` `[12:9]` | `READY_FOR_DATA` `[8]` | 协议语义 |
| --- | --- | --- | --- |
| `0x900` | `4`（`tran`，传输就绪态） | `1`（缓冲区就绪） | 写编程已完成，卡回到可接收下一条读写命令的正常状态 |
| `0xe00` | `7`（`prg`，编程忙态） | `0`（缓冲区满/忙） | 典型的写后 Flash 编程中状态，通常伴随 `DAT0` 拉低 |
| `0xf00` | `7`（`prg`，编程忙态） | `1`（缓冲区就绪） | 卡报告缓冲区已空/就绪，但状态机仍停留在 `prg` 未切回 `tran` |
| `0xc00` / `0xd00` | `6`（`rcv`，数据接收态） | `0` / `1` | 卡仍在等待主机继续发送剩余数据块或 `CMD12` 停止命令 |

:::

## 初步拆解：日志信号、示波器波形与“200ms 与 7ms”之谜

在动任何代码之前，先把已有日志、物理波形和对比平台驱动读透。

### 日志中藏着的三条关键线索

对完整 3500 余行日志做统计，可以立刻提炼出三条高价值线索：

- **常规通信与高速读写基线正常**：首次超时前，同一张卡在 `49.5 MHz` 下连续成功完成了 **924 次**写入，全部返回 `status=0x900`，其中不乏 `80ms`、`170ms`、`179ms` 的大耗时垃圾回收（GC）写入，期间零命令或数据 CRC 报错。
- **卡进入 `0xf00` 后不可自恢复，且单核 CPU 被忙等打满**：日志中某次仅发一轮 `CMD13` 就退出的最小耗时只有 **`11 us`**。这意味着一旦卡停在 `0xf00`，无休眠的 `do-while` 循环就会在单核 Cortex-A7 上以每秒数万次的频率空转 10 秒钟——这直接解释了超时前同步爆发的 AIQ 缓冲不足与音频 `overrun` 告警（属于单核被内核忙等抢占的次生现象，而非诱因）。更重要的是，即便经历 `msleep(60000)` 整整 60 秒总线静默，再经 `mmc_blk_fix_state()` 发送 `CMD12` 尝试退出，卡在随后的 3 秒内依然持续返回 `0xf00`，只有掉电复位重初始化才恢复。
- **`0xf00` 本身是一个反常状态组合**：正常 Flash 编程期间缓冲区满、`DAT0` 拉低，状态字常见为 `0xe00`；而日志中持续出现的 `0xf00` 意味着 `READY_FOR_DATA` 已经是 `1`，卡却始终卡在 `CURRENT_STATE = 7 (PRG)`。

### 示波器波形：排除主控采样与寄存器误读

紧接着用示波器（`200ns/div`，`2.5GSa/s`）探查了 RV1103B 的 `SDCLK`（C1）与 `SDCMD`（C2），分别抓到正常态（`0x900`）与超时态（`0xf00`）下 `CMD13` 的命令与响应帧：

- **正常态波形**：`CMD13` 发送前 `SDCLK` 处于平直低电平（说明 `dw_mmc` 的 `SDMMC_CLKEN_LOW_PWR` 自动门控停钟工作正常），发令时时钟唤醒，卡在 `SDCMD` 上回传的 R1 `[12:8]` 比特为 `1001`（`0x900`）；
- **异常态波形**：卡在物理 `SDCMD` 线上清晰回传了 `[12:8] = 1111`（`0xf00`），且后续 CRC7 与停止位均完整无畸变，约 8 个时钟后 `SDCLK` 自动停钟。

波形直接排除了“RV1103B 控制器采样偏移或寄存器读错”的怀疑：**`0xf00` 确实是 SD 卡自己发出来的。**

### 对照两平台驱动源码：解开“200ms 与 7ms”之谜

此时第二个疑问依然悬在头顶：同一张问题卡，为什么 RV1103B 恢复硬件 IO 后最大耗时约 200ms，对比平台却只有 7ms？相差近 30 倍，难道 RV1103B 写卡慢了一大截？

拿到对比平台的 MMC 核心层与自研 SDMMC 主控驱动后，谜底一目了然。两者的核心层 `card_busy_detect()` 统计写法完全一致，真正的差异出在**底层主控驱动 `host->ops->request()` 的完成边界**：

- **对比平台（自研 SDMMC 主控驱动）**：
  - 对 SD 卡槽默认不开启 `CMD23`（驱动仅在非 `MMC_CAP2_NO_MMC` 即 eMMC 场景读取 `support-cmd23` 配置），因此多块写固定走 `CMD25 + CMD12 (R1b)`；
  - 发送 `CMD12` 时，由于响应类型为 `R1b`（带忙信号），底层 HAL 在函数内部启用硬件忙检测并进入 `wait_event_timeout()` 休眠，**等待硬件中断报告 `DAT0` 拉高（最长 1000ms）之后，才调用 `mmc_request_done()` 返回上层**；
  - 等上层 `card_busy_detect()` 执行 `ktime_t start = ktime_get()` 开始计时时，卡的 180~200ms 写编程耗时早就在主控驱动内部消化完了，上层只能测到 0~7ms 的收尾耗时（或单块写 `CMD24` 不走 `CMD12` 的耗时）。
- **RV1103B（`dw_mmc` 驱动）**：
  - `dw_mmc` 不设置 `MMC_CAP_WAIT_WHILE_BUSY`，也不在 `request()` 内等待 `R1b` 的 `DAT0` 拉高；数据块或停止命令传输结束即回调 `mmc_request_done()`；
  - 卡的完整写编程与 GC 忙时间因此全部落入 `card_busy_detect()` 统计，表现为 ~200ms。

把两平台的时间轴上下对齐，就能直观看出这并非 30 倍性能差距，而是计时起点位置不同：

![两平台主机驱动忙等待归属边界与时序对比](/images/rv1103b-busy-boundary-timeline.svg)

按 SD 物理层规范，SDXC 卡单次写编程与内部 GC 耗时在 250ms~500ms 范围内均属正常，实测 ~200ms 完全处于规范区间内，距离 `card_busy_detect()` 默认 10 秒超时（甚至 2 秒截断）仍有充足余量。

## 关键转折：一个看似合理的假设，如何被两轮对照实验反转

解开“200ms 与 7ms”后，再回头看第一个疑问——“为什么只有 RV1103B 裸跑 `CMD13` 必现 `0xf00`？”——一个顺理成章的推测立刻浮出水面：

> 对比平台在 `DAT0` 拉低期间睡在底层硬件中断里，总线上不发 `CMD13`；RV1103B 恢复硬件 IO 后通过 `card_busy()` 查 `DAT0` 电平加休眠，总线上同样不发 `CMD13`。唯独 RV1103B 注释掉 `card_busy()` 后，在整段编程忙窗口里以单次十余微秒（每秒数万次）的频率连续发送 `CMD13`——是不是超高频的 `CMD13` 命令干扰了这张特定卡的内部编程固件，导致其锁死在 `0xf00`？

这个解释严丝合缝，几乎能自圆其说。但如果再深追一步：**怎么证明真正触发问题的是“高频 `CMD13`”，而不是“发 `CMD13` 本身”，或者“多块写模式差异（`CMD23` 与 `CMD12`）”？** 而且 `0xf00` 里 `READY_FOR_DATA` 已经为 `1`，超时那一刻物理 `DAT0` 线究竟是低还是高？

既然 SD 卡固件是黑盒，最好的办法就是把推测拆成**可证伪的单变量对照实验**。我们设计了两组几分钟就能跑完的实机验证：

- **验证一（拆解频率与 `CMD23` 两个变量）**：
  - 实验 1A：保持当前 `CMD13` 路径和 `MMC_CAP_CMD23` 不变，仅在 `do-while` 循环里加入延时（分别测 `msleep(2)`、`msleep(10)`、`msleep(100)`），把 `CMD13` 轮询频率从每秒数万次降到 10Hz，观察是否还出现 `0xf00`；
  - 实验 1B：不加任何延时（保留裸高频 `CMD13`），**仅在 `dw_mmc-rockchip.c` 中关闭 `MMC_CAP_CMD23`**，观察格式化结果与耗时。
- **验证二（读取 `0xf00` 超时瞬间的物理 `DAT0` 电平）**：
  - 在 `card_busy_detect()` 触发 `TIMEOUT status=0xf00` 时，顺手打印一次 `card->host->ops->card_busy(card->host)` 的返回值：返回 `1` 说明 `DAT0` 仍被卡拉低（内部真忙死锁）；返回 `0` 说明 `DAT0` 早已拉高（仅状态位滞留）。

实机结果出来后，局面立刻反转：

| 实验编号 | 改动变量（同板 + 同问题卡） | 实测结果 | 推出的直接结论 |
| --- | --- | --- | --- |
| 基线对照 | 开 `CMD23` + 裸 `CMD13`（无延时） | 格式化必现 `0xf00` 超时 | 故障复现基线 |
| 实验 1A | 开 `CMD23` + `CMD13` 加 `msleep(2 / 10 / 100)` | **依然稳定必现 `0xf00` 超时** | **排除“高频 `CMD13` 压垮卡固件”假设**，与轮询频率无关 |
| 实验 1B | **关 `MMC_CAP_CMD23`** + 裸 `CMD13`（无延时） | **连续 3 次格式化全部通过**，最大耗时 `184ms` | **真正触发变量是 `CMD23`**；同时再次印证 ~184–200ms 写忙口径 |
| 实验 2 | 复现 `0xf00` 超时时打印 `card_busy()` | **返回值为 `0`（`DAT0 = HIGH`）** | **卡内部编程实际已经结束并释放了 `DAT0`**，仅 `CURRENT_STATE` 滞留 `PRG` |
| 历史对照 | 开 `CMD23` + SDK 原厂 `card_busy()` | 连续 200 次格式化全部通过，最大耗时约 `200ms` | 见下文协议闭环解释 |

这组 2×2 实验矩阵非常有说服力：

- 实验 1A 亲手推翻了“高频 `CMD13` 干扰”的初判——降频到每秒仅 10 次依然必现；
- 实验 1B 在保留裸高频 `CMD13` 的前提下，仅关闭 `MMC_CAP_CMD23` 便立刻通过，而且测得最大耗时 `184ms`，与硬件 IO 路径测得的 ~200ms 几乎重合；
- 实验 2 的 `card_busy() == 0` 成为最关键的一块拼图：报 `0xf00` 时，物理 `DAT0` 线早就拉高了。

## 穿透内核源码与 SD 协议：完整闭环全部现象

带着上述实验数据回查 Linux 5.10 MMC 源码与 SD 物理层规范，整条因果链彻底贯通。

### 内核如何决定走 `CMD23` 还是 `CMD12`

在 `drivers/mmc/host/dw_mmc-rockchip.c` 中，Rockchip 平台默认向主控能力位声明了 `MMC_CAP_CMD23`：

```c
static unsigned long dw_mci_rk3288_dwmmc_caps[4] = {
    MMC_CAP_CMD23,
    MMC_CAP_CMD23,
    MMC_CAP_CMD23,
    MMC_CAP_CMD23,
};
```

SD 卡初始化完成后，块设备层 `drivers/mmc/core/block.c` 会检查主控和卡两侧的能力交集：

```c
if (mmc_host_cmd23(card->host)) {
    if ((mmc_card_mmc(card) &&
         card->csd.mmca_vsn >= CSD_SPEC_VER_3) ||
        (mmc_card_sd(card) &&
         card->scr.cmds & SD_SCR_CMD23_SUPPORT))
        md->flags |= MMC_BLK_CMD23;
}
```

只要卡在自身 `SCR` 寄存器中声明了 `SD_SCR_CMD23_SUPPORT`，内核在进行多块读写时就会填充 `mrq->sbc`（即 `CMD23`，`SET_BLOCK_COUNT`），否则保持 `mrq->sbc == NULL`。

落到 `drivers/mmc/host/dw_mmc.c` 的数据完成状态机 `STATE_DATA_BUSY` 中，这两条路径的处理截然不同：

```c
if (!err) {
    if (!data->stop || mrq->sbc) {
        if (mrq->sbc && data->stop)
            data->stop->error = 0;
        dw_mci_request_end(host, mrq);
        goto unlock;
    }

    /* stop command for open-ended transfer */
    if (data->stop) {
        ...
        send_stop_abort(host, data);
    }
}
```

- **开启 `CMD23`（预定义块数传输）**：主控先发 `CMD23(N)` 告知本次写入精确块数 `N`，再发 `CMD25` 传输 `N` 个数据块，数据传完后 `mrq->sbc` 非空，驱动**直接结束请求，末尾不发 `CMD12`**；
- **关闭 `CMD23`（开放式多块传输）**：主控直接发 `CMD25` 传数据，传完后由 `send_stop_abort()` 显式发送 `CMD12`（`STOP_TRANSMISSION`）通知卡结束写入。

回头核对对比平台的自研 SDMMC 驱动：其解析 DTS 时明确以 `if (!(mmc->caps2 & MMC_CAP2_NO_MMC))` 做了隔离，仅对 eMMC 槽读取 `support-cmd23` 并设置 `MMC_CAP_CMD23`（连编译宏都命名为 `ENABLE_EMMC_PRE_DEFINED_BLK_CNT`），SD 卡槽默认关闭 `CMD23`，因此天然走的是 `CMD25 + CMD12` 路径。

### 协议状态机对比：为什么只有 `CMD23` 触发 `0xf00`

按 SD 物理层规范（Part 1, Section 4.3.14），两种多块写收尾依赖的卡内状态机分支不同：

- **走 `CMD25 + CMD12`（开放式收尾）**：卡在收到主机显式发出的 `CMD12` 后，进入 `CMD12` 处理分支，完成内部 Flash 编程、拉高 `DAT0`，并显式将 `CURRENT_STATE` 从 `prg (7)` 切换回 `tran (4)`，后续 `CMD13` 返回 `0x900`。
- **走 `CMD23 + CMD25`（预定义自动收尾）**：总线上没有 `CMD12`。卡必须依靠内部块计数器在收齐第 `N` 块后自动进入 `prg (7)`，并在编程完成、释放 `DAT0` 的同时，**自动把 `CURRENT_STATE` 从 `prg (7)` 切回 `tran (4)`**。

这张问题卡在 `SCR` 中宣称支持 `CMD23`，但其内部固件的 `CMD23` 自动收尾分支存在状态机缺陷：在连续成功完成 924 次写入后的某次写操作中，卡已经正确收齐了全部数据、写完了 Flash、释放了物理 `DAT0`（实验 2 实测 `card_busy() == 0`）并置位了 `READY_FOR_DATA = 1`，**却未能将 `CURRENT_STATE` 从 `7 (PRG)` 更新回 `4 (TRAN)`**，于是 `CMD13` 持续返回 `0xf00`。

而 Linux 内核 `include/linux/mmc/mmc.h` 中的 `mmc_ready_for_data()` 对两个字段做了严格联合校验——注释里甚至提前点出了此类卡端缺陷：

```c
static inline bool mmc_ready_for_data(u32 status)
{
    /*
     * Some cards mishandle the status bits, so make sure to check both the
     * busy indication and the card state.
     */
    return status & R1_READY_FOR_DATA &&
           R1_CURRENT_STATE(status) == R1_STATE_TRAN;
}
```

到这里，还有一个值得提前堵住的反问：**会不会是 RV1103B 主控在 `CMD23 + CMD25` 时少发了数据块，导致卡一直等数据没退出？** 协议状态位直接给出了否定的证据：

- 按 SD 规范，如果主机发送的块数少于 `CMD23` 约定数量，卡应停留在 **`rcv (6)`（数据接收态，`0xc00` / `0xd00`）** 等待后续数据，而不是进入 **`prg (7)`（编程态，`0xf00`）**；
- `CURRENT_STATE = 7 (PRG)`、`READY_FOR_DATA = 1` 且 `DAT0 = HIGH`，说明卡已经收齐数据并结束了编程；更何况超时后主机静默 60 秒再补发标准 `CMD12`，卡仍拒绝回到 `tran (4)`，这明确属于卡端固件违背 SD 规范。

同时，前面 2×2 矩阵里最后一块拼图——**“为何开着 `CMD23` 恢复硬件 IO（`card_busy()`）也能连过 200 次”**——也顺理成章地解开了：

```c
/* drivers/mmc/host/dw_mmc.c */
static int dw_mci_card_busy(struct mmc_host *mmc)
{
    struct dw_mci_slot *slot = mmc_priv(mmc);
    u32 status = mci_readl(slot->host, STATUS);

    return !!(status & SDMMC_STATUS_BUSY);
}
```

`card_busy()` 只读取 `STATUS[9]` 反映的物理 `DAT0` 电平，完全不发 `CMD13` 检查 `CURRENT_STATE`。既然问题卡在写完后正常拉高了 `DAT0`（`card_busy() == 0`），`card_busy_detect()` 便直接构造 `0x900` 退出并继续下一次读写，恰好绕过了卡端 `CURRENT_STATE` 粘滞在 `PRG` 的报告缺陷。

把协议状态机分叉与整条五步排查路线汇总在一张全景图中：

![CMD23 与 CMD12 状态机分叉全景以及五步对照排查推理路线](/images/rv1103b-cmd23-state-and-reasoning.svg)

### 检索 Linux 主线历史与完整修复策略

查完根因后，翻阅内核源码中的 `drivers/mmc/core/quirks.h`，会发现这类“宣称支持 `CMD23` 却在多块写时滞留 `PRG` 状态”的 SD 卡并不是孤例——主线内核早已为其维护了专门的 `MMC_QUIRK_BLK_NO_CMD23` 兼容表：

```c
/*
 * Some SD cards lockup while using CMD23 multiblock transfers.
 */
MMC_FIXUP("AF SD", CID_MANFID_ATP, CID_OEMID_ANY, add_quirk_sd,
          MMC_QUIRK_BLK_NO_CMD23),
MMC_FIXUP("APUSD", CID_MANFID_APACER, 0x5048, add_quirk_sd,
          MMC_QUIRK_BLK_NO_CMD23),
MMC_FIXUP(CID_NAME_ANY, CID_MANFID_DH, CID_OEMID_ANY, add_quirk_sd,
          MMC_QUIRK_BLK_NO_CMD23),
```

其中上游提交 `91516a2a4734`（`mmc: core: apply NO_CMD23 quirk to some specific cards`）的 commit message 里，记录的复现平台正是 RK3288 `dw_mmc-rockchip`，报错日志同样是 `Card stuck in programming state! ... card_busy_detect`；而 Rockchip SDK 后续也在提交 `dd3e0d214128` 中针对一批不符合规范的安防监控 SD 卡补入了 `MMC_QUIRK_BLK_NO_CMD23`。

至此，为什么**不能只恢复 `card_busy()` 就草草收工**，也就非常清楚了：

- 恢复 `card_busy()` 确实能绕过常规写入路径的 `CMD13` 校验，并消除单核 CPU 空转引发的音视频 `overrun`；
- 但内核中仍有错误恢复（`mmc_blk_mq_rw_recovery()`）、卡在位探测与 `ioctl` 等路径会直接调用 `mmc_send_status()` 发送 `CMD13`。如果继续对存在 `CMD23` 固件缺陷的卡启用 `CMD23`，一旦运行中偶发读写重试进入恢复路径，依然可能再次踩中 `0xf00`。

因此，完整的分层修复建议如下：

| 修复层 | 具体改动 | 解决的问题 |
| --- | --- | --- |
| 写后忙检测路径（必做） | 恢复 `card_busy_detect()` 中 SDK 原厂 `card_busy()` + `usleep_range(100, 150)` 逻辑（当前已启用 `hrtimer`），并将原先 2 秒人为截断放宽至 5 秒或保留默认 `timeout_ms` | 消除单核 CPU 忙等导致的 AIQ/音频 `overrun`，留足老化卡 GC 余量 |
| `CMD23` 兼容性（方案 A，最小影响） | 读取问题卡 CID 并在 `drivers/mmc/core/quirks.h` 为其添加 `MMC_QUIRK_BLK_NO_CMD23` | 与 Linux 主线实践一致，精准回退该类卡至 `CMD25 + CMD12`，不影响其他卡 |
| `CMD23` 兼容性（方案 B，安防宽兼容） | 若现场定制/白牌监控卡型号繁杂，可参考对比平台策略，仅对 SD 卡槽关闭 `CMD23`（**保留 eMMC 槽的 `MMC_CAP_CMD23`**，以保障 eMMC Reliable Write 等特性） | 从源头避免未知 SD 卡的 `CMD23` 固件缺陷；50MHz High Speed 下 `CMD12` 与 `CMD23` 单请求命令开销相近，对 SD 吞吐影响很小 |

::: details 实用命令：在板端快速核查 SD 卡 CID、SCR 与 CMD23 能力

排查同类 SD 卡兼容性问题时，可直接从 `sysfs` 读取卡的硬件身份与寄存器，便于核对是否需要补充 `quirks.h`：

```bash
# 查看制造商 ID (manfid)、OEM ID、产品名 (name) 与完整 128-bit CID
cat /sys/block/mmcblk0/device/manfid
cat /sys/block/mmcblk0/device/oemid
cat /sys/block/mmcblk0/device/name
cat /sys/block/mmcblk0/device/cid

# 查看 64-bit SCR 寄存器（最低字节 bit 1 为 SD_SCR_CMD23_SUPPORT）
cat /sys/block/mmcblk0/device/scr

# 查看当前总线工作模式与实际时钟（需挂载 debugfs）
cat /sys/kernel/debug/mmc0/ios
```

:::

## 复盘：可复用的嵌入式 SD/MMC 排错清单

回到开篇的两个疑问：同一张卡之所以只在一个平台卡死 `0xf00`，是因为 RV1103B 开启了 `CMD23` 且业务分支恰好切到了 `CMD13` 轮询，从而把该卡 `CMD23` 自动收尾后 `CURRENT_STATE` 粘滞 `PRG` 的固件缺陷暴露出来；而“200ms 与 7ms”的反差，则是两平台底层主控驱动对 `DAT0` 忙等待的归属边界不同造成的统计错觉。

跳出具体芯片和这一张卡，这次排查里有 4 条经验可以直接复用到后续的嵌入式 Linux 存储调试中：

- **跨平台比对耗时数字前，先核对计时边界**：对比两个平台的 `card_busy_detect()` 耗时前，先检查主控驱动是否设置了 `MMC_CAP_WAIT_WHILE_BUSY` 或在 `request()` 内部等待 `R1b` 的 `DAT0` 拉高；否则很容易把“底层吸收了忙等待”误判为“某平台写卡快 30 倍”。
- **对“听起来很合理”的推断，务必补做可证伪的单变量实验**：本次如果停留在“高频 `CMD13` 压垮卡固件”的直觉推论上，就会忽略 `CMD23` 在错误恢复路径的隐患。花几分钟加一次 `msleep` 降频和一次 `card_busy()` 电平打印，直接把真根因翻了出来。
- **交叉解读 R1 状态字与物理 `DAT0` 引脚**：遇到 `Card stuck in wrong state!` 时，不要把所有 `PRG` 超时一概归结为“卡慢”或“坏卡”。把 `0x900`、`0xe00`、`0xf00`、`0xc00` 与 `card_busy()`（`DAT0` 电平）交叉比对，几秒钟就能切分出“卡内部真忙死锁”“主机少发块停在 `rcv`”“已释放 `DAT0` 但状态位粘滞”三种截然不同的故障模式。
- **修改核心层默认行为前，先查 `git log` 与 `quirks.h`**：历史改动中注释掉 `card_busy()` 虽解决了当年无 `hrtimer` 的旧问题，却在单核 SoC 上埋下了中断/CPU 空转与 `CMD13` 兼容风险；同时，遇到单张 SD 卡异常时优先检索 `drivers/mmc/core/quirks.h` 与主线提交，往往能直接对照到业界已沉淀的同类硬件边界。

## 延伸：这次日志与源码中容易被忽略的七个底层细节

在定位完 `CMD23` 主线根因之后，回头重新梳理完整串口日志、内核源码改动和示波器波形，还可以挖出 7 个在常规排错中极易漏看、但对嵌入式存储稳定性非常关键的系统级细节：

### `CMD23` 叠加 `card_busy()` 存在写后卡端错误的静默盲区

开启 `CMD23` 后多块写末尾不发 `CMD12`（没有 `stop.resp[0]`），而 SDK 原厂 `card_busy_detect()` 的 `card_busy()` 分支仅读取 `DAT0` 电平，并未填充 `*resp_errs`，退出后也不补发 `CMD13`：

```c
/* drivers/mmc/core/block.c */
if (!(card->host->caps2 & MMC_CAP2_NO_SD) && card->host->ops->card_busy) {
    status = card->host->ops->card_busy(card->host) ?
         0 : R1_READY_FOR_DATA | R1_STATE_TRAN << 9;
    if (!status)
        usleep_range(100, 150);
} else {
    ...
    if (resp_errs)
        *resp_errs |= status;
}
```

结果就是调用方 `mmc_blk_card_busy()` 拿到的 `status` 始终为 `0`。如果老化卡在写编程阶段转入内部写保护（`R1_WP_VIOLATION`）或发生 NAND ECC/控制器异常（`R1_CARD_ECC_FAILED`、`R1_CC_ERROR`），内核完全感知不到，仍会向文件系统返回写入成功。Linux 主线 `drivers/mmc/core/mmc_ops.c` 的 `mmc_busy_status()` 明确用 `if (busy_cmd != MMC_BUSY_IO && host->ops->card_busy)` 排除了普通块 I/O，正是为了守住写后 R1 错误检查。对 SD 卡槽关闭 `CMD23`（恢复 `CMD12` 的 R1 响应）或在 `DAT0` 拉高后补发一次 `CMD13` 检查错误位，才能补齐这个盲区。

### 日志里隐藏的一次静默读恢复（`timeout_ms=100`）

首次 `0xf00` 超时前约 13 秒，原始日志里夹着一条极不起眼的记录：

```text
[  222.250358] dwmmc_rockchip 20d20000.mmc: card_busy_detect: OK elapsed 737 us, status=0x900, timeout_ms=10000
[  222.618650] dwmmc_rockchip 20d20000.mmc: card_busy_detect: OK elapsed 11 us, status=0x900, timeout_ms=100
[  222.665380] dwmmc_rockchip 20d20000.mmc: card_busy_detect: OK elapsed 785 us, status=0x900, timeout_ms=10000
```

在 `block.c` 中，正常写后等待传 `MMC_BLK_TIMEOUT_MS`（`10000 ms`），写恢复 `mmc_blk_fix_state()` 经 `mmc_set_data_timeout()` 计算出的 SDXC 写超时为 `3000 ms`；**唯一会产生 `timeout_ms=100` 的路径，是 SD 读请求失败后进入 `mmc_blk_mq_rw_recovery() -> mmc_blk_fix_state()`**（`drivers/mmc/core/core.c` 中 SD 读超时上限 `limit_us = 100000`）。由于 `mmc_blk_mq_rw_recovery()` 恢复成功时不输出任何错误日志，这次长达 `368 ms` 的读异常重试在默认日志里完全隐身——说明这张卡在触发 `0xf00` 之前已经存在介质读边缘问题。

### “短时间内两次复位即强踢卡”策略与 2 秒截断的级联风险

部分 IPC 业务分支会在 `mmc_blk_reset()` 中叠加自研看门狗策略（例如“5 分钟内触发两次复位即调用虚拟拔卡卸载设备”）。本次日志显示，第二次 `mmc_blk_reset()` 其实已经完成了 `400 kHz -> 49.5 MHz` 的重新初始化并恢复通信，随后却因命中“5 分钟内两次复位”被直接卸载 `/dev/mmcblk0`，导致正在更新 FAT32 索引的格式化进程瞬间报 `Input/output error` 并留下脏卷。

更隐蔽的风险在于它与 SDK 2 秒超时截断（提交 `c95ecab515064`）的叠加效应：老化卡只要在 5 分钟内偶发两次超过 2 秒的重度 GC，就会连续触发两次复位并被强行踢掉线。此外，实现这类跨复位时间窗口统计时，还需留意三个常见编码细节：避免用无锁 `static` 全局时间戳让 eMMC / SDIO / SD 多个卡槽互相串扰；注意 Linux 开机 `INITIAL_JIFFIES` 初始值位于 `2^32 - 300*HZ` 附近（实测 `get_jiffies_64()` 在开机 361 秒时为 `4295024640`），不应依赖“初值 0 碰巧差值很大”的巧合；重调度卡探测延时应使用 `msecs_to_jiffies()` 而非写死常量 tick。

### 对比平台隐藏的 1 秒底层 `DAT0` 硬超时

对比平台上虽然已把数据读写超时放宽到了数十秒，但底层驱动在每次 `CMD12 (R1b)` 后调用硬件中断等待 `DAT0` 拉高时，仍保留了硬编码的 **`1000 ms`（1 秒）** 上限——实际上只有 RV1103B 2 秒截断的一半。当老化卡出现超过 1 秒的极端 GC 尖峰时，看似“余量更大”的对比平台反而会先在主控驱动层触发 `DAT0` 忙超时。排查超时余量时，必须把核心层超时与主控驱动内部的 `R1b` 忙等待上限一起核对。

### 未配置 `max_current_330` 导致 SDXC 全程运行在 `XPC=0` 省电限流档

在 `drivers/mmc/core/sd.c` 初始化阶段，内核仅当主机声明的可供电流大于 `150 mA` 时才在 `ACMD41` 中置位 `SD_OCR_XPC`（`XPC=1`，允许 SDXC 使用最高约 `0.54 W / 150 mA` 的性能模式）：

```c
max_current = sd_get_host_max_current(host);
if (max_current > 150)
    ocr |= SD_OCR_XPC;
```

当前两个平台的主控驱动都未给 `mmc->max_current_330` 赋值（默认为 `0`），导致 3.3V High Speed 模式下的 SDXC 卡全程工作在 `XPC=0`（省电限流档，上限 `0.36 W / ~100 mA`）。虽然这不是 `0xf00` 的病因，但在 3.3V 供电充足（≥300 mA）的录像设备上，长期限流会让部分 SDXC 卡降低内部 NAND 并行编程能力，从而放大单次写忙与 GC 耗时尖峰。

### IPC “格式化”本质是全盘预分配与重度写压测，普通 `mkfs.vfat` 难以等价复现

与桌面系统简单的 `mkfs.vfat` 不同，安防 IPC 设备的“格式化”为了避免 7×24 小时循环录像产生 FAT32 碎片并降低掉电损坏 FAT 表的风险，通常会执行一套完整的全盘预分配流程。从本次串口日志可以清楚看到完整的五个阶段：

1. **扩容卡探测**：跨越全盘容量偏移做抽样读写校验，筛查虚标容量卡；
2. **建立 FAT32 结构**：创建两份 32-bit FAT 表（128GB 卡按 32KB 簇划分，单份 FAT 表约 15MB、共约 385 万个簇项）；
3. **全盘 `fallocate` 预分配槽位**：提前向文件系统划好固定数量与大小的环形录像槽位（本次日志为 468 个 MP4 槽位 + 210 个图片槽位，几乎铺满整张 118 GiB 空间的 FAT 簇链），后续录像只做定长覆写、不再频繁建删文件；
4. **槽位头部写零**：遍历 468 个 MP4 槽位写入清零头，防止旧数据干扰；日志中的静默读恢复与首次 `0xf00` 超时正爆发在此阶段；
5. **并发填充二进制索引文件**：多线程创建并灌写视频与事件索引文件。

因此，遇到 IPC 现场反馈“格式化必败”时，如果在 PC 或板端只跑一次 `mkfs.vfat`（仅写几十 MB 空表）未复现，不能直接判定硬件正常，应使用持续多块顺序/元数据混合写入（如 `dd` / `fio` 配合 `fsync`）才能等价复现。

### 单核 SoC 实时流级联过载与 `SDMMC_CLKEN_LOW_PWR` 自动停钟收益

日志中大量出现的 ISP/AIQ 缓冲不足与音频 `overrun` 告警，严格只在 10 秒与 3 秒的裸 `CMD13` 轮询窗口内爆发，一旦进入 `msleep(60000)` 立刻消失。即便每次 `CMD13` 底层通过中断等待完成，但在单核 Cortex-A7 上每十余微秒高频唤醒一次的中断与调度开销，依然足以把实时音视频流水线挤垮。

同时，示波器波形也印证了 `dw_mmc` 的 `SDMMC_CLKEN_LOW_PWR` 在空闲约 8 个时钟后会自动门控停钟：采用 `card_busy()` 休眠轮询时，在卡内 200ms NAND 峰值编程电流期间 `SDCLK` 全程保持低电平静默；而裸 `CMD13` 紧循环相当于让 `49.5 MHz` 时钟叠加在 NAND 峰值写电流之上持续翻转，对单核负载、EMI 以及 3.3V 电源纹波都更不友好。
