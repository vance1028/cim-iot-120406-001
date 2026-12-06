# 社区连廊的无障碍电梯接送

两栋居民楼的电梯和连廊呼叫器联调。楼层号与开门侧是两个字段。通行时间单位为秒，载荷区间单位为千克。 设备、场地和交班资料均为合成数据。

用 Node.js 22.14.0。仅使用 Node.js 内置库。可在不同终端分别启动需要的台架。

```text
npm run device -- west 7320
npm run device -- east 7321
npm run serve -- 7330 data/site.json data/shift.json --west=7320 --east=7321
npm test
```

第二个参数为本地端口，传 0 时会报告系统分配的端口。第三个参数可指定另一份设备表。设备间独立启动和重启。帧格式见《协议》。`serve` 不带 `--west/--east` 时以离线模式启动，只用班次资料与注入观测核对；带了端口才与台架联机。

| 设备 | 接线 | 数据项 | 现场值顺序 | 可写 |
| --- | --- | --- | --- | --- |
| `west` | legacy | `stop` | 开门见证为楼层、门侧（1 前，2 后）及载重下上界 | 是 |
| `east` | modern | `door` | 楼层、门侧、累计进组与出组 | 是 |
| `call` | modern | `presence` | 呼叫器见证的房号代号、确认进出方向、陪同数和轮椅数 | 否 |

`data/site.json` 记录场地、仪表和当前参数。`data/shift.json` 保存来自现场班次的原始观察和各使用方的来件，时间是班始后的秒数。台架启动时使用设备表的静态读数。班次文件可用于对照原始证据，设备进程接受独立的新读数。

## 接送规则

服务只接两座合成电梯（`west`、`east`），不接实梯；`call` 只是现场呼叫器，不是电梯。跨楼必须经 `W4:rear — E4:front` 连廊换乘，同楼直达。

给住户亮“进这台”之前，三者必须同时成立，缺一不承诺：

1. **门侧**：该轿厢在该层登记并开这一侧，且在“可能实际到门”的整段区间内没有门故障（`data/site.json` 的 `faults`）。
2. **全组能上**：随行人数与轮椅一起按场地表的合成体重高界核算，不能保了轮椅丢下陪同。
3. **下一步有地方下**：第二段登车门与到达门有效；否则必须已在乘客接受、且真实租到的候补位。

连廊等候按 `corridorDoorTravel`（换乘门移动）、`links`（连廊行走）、两台梯的 `liftLeadSeconds`/`liftHopSeconds` 与设备时钟误差一起算，超过住户允许的 `holdSeconds` 时不承诺；`W4:refuge` 等候补位只在开放时段内、且经乘客接受后才能替代连廊。连廊与候补位都按窗口租用，一组容量同一时段只发给一张单，不允许占用过夜。

**预期离开 ≠ 确实离开。** 预计离开时刻过了只把租约标为 `overdue`，位置仍占着；只有呼叫器退出、东梯出组或现场确认这类证据才释放，才计入“真实空出的连廊位”。

**设备证据的边界。** 旧梯 `stop` 只证明楼层、门侧和载重区间；载重增加可能来自其他乘客，不能确认呼叫者已进梯。东梯 `door` 的累计进/出组只证明有组经过，不绑定姓名。呼叫器的 `未上 / 登车 / 退出` 必须落在设备在对应门区确实有触点的范围内才算证成。

**失联与重连。** 旧梯短时失联不撤回已收到的停靠：请求暂存为 `held_offline`，重连后补写；联机一侧只要门区有证据就继续接。重连报告分别列出哪个停靠还可能开门、谁的下一段仍有效、哪一处连廊位真的空出。

**承诺与改排。** 指引获准时的原文（门侧、窗口、下一段、候补位、三条核对）封存在承诺台账，后续门故障、人工优先停靠只追加修订并记录原因；无法在可核对时间完成第二段、也没有乘客已接受的候补位时才结束，并保留原承诺。

**重呼。** 已走一段又按设备证据退回起点，可重呼同一目的地；旧单结束并释放席位与连廊位，新单重新占用，同一个随行席不会留在两张单上。未上梯者接受稍迟出发时，呼叫器显示“受理时刻”与“实际可进梯窗口”两个不同字段。

## 本地接口

```text
GET  /                                  服务自检
POST /request                           住户呼叫：room, from, to, companions, wheelchairCount, holdSeconds, at, requestedStandby?
POST /order/:id/dispatch                物业派停靠：legIndex, at（同一趟可多次）
POST /order/:id/confirm                 呼叫器确认：direction=unconfirmed|entered|exited, at
POST /order/:id/presence                分批过门核对：at
POST /order/:id/recall                  退回起点后同席位重呼：at
POST /order/:id/delay                   未上梯者接受稍迟出发：delaySeconds, at
POST /order/:id/cancel                  取消
POST /order/:id/return                  标记退回起点（需设备/呼叫器证据）
GET  /order/:id                         呼叫器视图（受理 vs 可进梯）
GET  /order/:id/segments                还能走哪一段
GET  /ledger?orderId=                   承诺台账：原文、修订、结束原因
GET  /report                            物业核对：停靠可能开门、下一段有效、真实空位
POST /observe                           注入现场观测（回读台架序号后才承认）
POST /replay                            重放班次资料 { path }
POST /device/:id/offline|online         台架失联/重连
POST /fault | /fault-clear              门故障登记/解除
POST /priority                          人工插入优先停靠 { deviceId, extraSeconds }
```

订单视图里 `accepted` 是受理登记，`canBoard` / `current.board` 是实际可进梯的窗口；`boarding` / `next` 是最近一次发出的承诺原文，重排后的当前安排见 `current`，历史变更见 `/ledger`。

