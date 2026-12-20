# 代理钱包

[English](README.en.md)

一个供 AI 代理使用的私密钱包，以 MCP 服务器的形式提供。

持有人在链上为一笔额度注资，并设定每日限额（见 `contracts/src/AgentAllowance.sol`）。代理有四个工具：查询余额、向别人付款、查看自己收到的款项，以及列出自己的付款记录。金额、限额和收款对象都对外人隐藏。持有人能看到每一笔付款。

> **仅限本地演示。** Wraith 的合约已部署到 BNB Chain 主网，网站 [wraithbnb.com](https://wraithbnb.com) 也有代理界面，但这个工具服务器只能连接本地演示链运行。只使用测试资金。在依赖这里的任何内容之前，请先阅读[限制](#limits)。

<a id="run-it"></a>

## 运行

需要 Node 24+、[Foundry](https://getfoundry.sh)，以及从仓库根目录启动的本地演示链。

```sh
npm install
cd contracts && forge soldeer install && forge build && cd ..   # 只需一次：下载合约依赖，编译到 contracts/out
npm run demo:chain                                        # 终端 1：带有两个预置代理的本地链
node agent/scripts/make-config.ts "Research agent"        # 写入 agent/agent.local.json
```

演示会预置两个代理，都由联系人“Mara”注资：`Research agent`（500 美元，每日 100）和 `Price feed agent`（200 美元，每日 50）。

`make-config.ts` 的参数为 `"<agent name>" [deployment.json] [out.json]`。默认输入是 `app/src/deployment.local.json`，默认输出是 `agent/agent.local.json`。重启演示链会生成一条新链，所以之后要重新写一次配置。

## 添加到 MCP 客户端

```json
{
  "mcpServers": {
    "wraith-wallet": {
      "command": "node",
      "args": ["/absolute/path/to/wraith/agent/src/server.ts"],
      "env": { "AGENT_WALLET_CONFIG": "/absolute/path/to/wraith/agent/agent.local.json" }
    }
  }
}
```

服务器通过 stdio 通信。在仓库根目录执行 `npm run agent` 可以手动启动它（需要先设置 `AGENT_WALLET_CONFIG`，启动后会等待客户端连接）。

## 配置文件

`AGENT_WALLET_CONFIG` 是一个 JSON 文件的路径：

| 字段 | 含义 |
|---|---|
| `rpcUrl`、`chainId` | 所用的链 |
| `allowance`、`allowanceId` | AgentAllowance 合约，以及该代理在其中的额度 |
| `agentKey` | **机密。** 代理用来签署付款的密钥 |
| `seedHex` | **机密。** 32 字节，代理的收款密钥由它而来 |
| `noteKey` | **机密**，可选。与持有人共享；用来封存每笔付款上“付给谁、为什么”的备注 |
| `factory`、`accountCreationCode`、`announcer`、`registry` | 一次性账户相关的合约 |
| `token` | 私密美元代币 |
| `startBlock` | 可选。从哪里开始读取链上历史。默认为 0 |
| `names` | 可选。名称 → 地址，涵盖代理可以按名称付款的所有对象 |
| `stipendWei` | 可选。附在每个输出上的 BNB，让该输出的持有人日后可以向中继方付费。默认为 0.02 BNB |

这三项机密不会由任何工具返回，也不会写入日志。文件本身以明文保存它们，所以不要把它放进 git，也不要让模型的文件访问权限接触到它。

## 工具

所有金额均以美元计，用十进制字符串表示（`"12.50"`）。返回结果为 JSON 文本。

| 工具 | 输入 | 返回 |
|---|---|---|
| `wallet_balance` | 无 | `balance`、`dailyLimit`、`spentToday`、`leftToday`、`paused`。`leftToday` 是此刻单笔付款的最大金额：今日限额之内的剩余部分；如果全部余额比它小，则为全部余额 |
| `wallet_pay` | `to`（名称或地址）、`amount`、`purpose` | `status`（`"sent"` 或 `"blocked"`）、`amount`、`txHash`，已拦截时还有 `reason` |
| `wallet_received` | 无 | 付给代理的款项：`amount`、`block`、`txHash`、`account` |
| `wallet_history` | 无 | 代理尝试过的每一笔付款，最新的在前：`status`、`requested`、`sent`、`to`、`purpose`、`time`、`block`、`txHash` |

有三件事模型必须知道，工具说明里也都写明了：

- **超出限额的付款不会被拒绝。** 合约会让它通过，但携带的金额为零，这样外人就无法看出触及了限额。工具会回读实际发送的金额，并返回 `"blocked"`。要以 `status` 为准，而不是以“交易存在”这一事实为准。
- **持有人能看到一切**：付给谁、付了多少，以及代理写下的用途。
- **收到的钱是分开的。** 它不属于 `balance`，`wallet_pay` 也不能花它。

付款的发出过程：从注册表读取收款方的收款密钥，并与其中存储的哈希核对。再从其他已注册用户中随机抽出三把诱饵密钥。抽取时可以重复，所以用户少时，同一个人可能被抽中不止一次。一笔交易向四个新的一次性账户付款；其中一个存有这笔钱，另外三个存的是加密的零。

失败情况（名称未知、金额无效、钱包已暂停、没有 BNB 支付手续费、链无法连接）会以工具错误的形式返回，并附一句简单明了的说明。付款一次只执行一笔。

## 测试

```sh
npm test -w agent
```

共六项测试。它们会在端口 8593 和 8592 上启动自己的演示链，通过 `src/wallet.ts` 中的普通函数在两个预置代理之间付款，然后用 MCP SDK 的客户端通过 stdio 驱动真实的服务器。运行前需要先完成[运行](#run-it)一节中的合约编译（在 `contracts/` 中执行 `forge soldeer install && forge build`）。

<a id="limits"></a>

## 限制

- **目前仅支持本地链。** 钱包用 Zama 的本地替代实现（`sdk/src/fhe-local.ts`）来构造和读取金额，在没有它的链上会拒绝运行（`src/wallet.ts` 中的 `requireLocal`）。在公开网络上，需要换成 Zama 的中继方 SDK。Web 应用已经接入，这个工具服务器还没有。
- **在本地链上，金额并不私密。** 替代实现把金额以可读的形式存储在节点上。任何拿到 RPC URL 的人都能读取每一笔余额、限额和付款。这是为本地开发有意这样设计的，也正因如此，这里的任何内容目前都还不能证明对节点运营者具备隐私性。
- **代理的签名地址是公开的。** 同样公开的还有：存在一笔额度这一事实、它的持有人是谁，以及它是否已暂停。
- **限额隐藏的是上限，而不是活动本身。** 外人能看到代理付了款、何时付款，以及涉及哪四个一次性账户。他们看不到金额、四个账户中哪一个是真的，也看不到付款是否已拦截。
- **已拦截的付款仍然要花费 BNB。** 交易照常完成，所以网络手续费和四份手续费备用金都会花掉。
- **代理收到的钱不受持有人的限额约束。** 它进入代理自己的一次性账户，由 `seedHex` 控制。持有人看不到它，不能为它设上限，也不能把它收回。这个钱包目前还没有花这笔钱的工具，但持有种子的人可以花。
- **`wallet_received` 不列出空账户。** 这样可以隐藏指向该代理的诱饵输出，但一笔收到的款项一旦花掉，也同样会被隐藏。
- **人群规模小。** 注册用户很少时，总是同一批人反复充当诱饵。
- **配置文件以明文保存密钥。** 对用完即弃的本地密钥没有问题。对其他任何用途都不行。
- 未经审计。
