<p align="center"><img src="brand/banner-agents.png" alt="Wraith：BNB Chain 上为 AI 代理而设的私密余额。" width="100%"></p>

# Wraith

[English](README.en.md)

**BNB Chain 上为个人和 AI 代理而设的私密余额。**

[网站](https://wraithbnb.com) · [X：@WraithBNB](https://x.com/WraithBNB) · [GitHub](https://github.com/brouiht-ui/wraith) · [BNB Chain Privacy Hackathon](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon) · [设计文档](LAYER-DESIGN.md) · [参赛提交进度](SUBMISSION.md)

在 BNB Chain 上持有和发送资金时，金额是加密的，收款方是一个全新的一次性账户，没有人能把它和收款方本人联系起来，而且每一笔付款都隐藏在诱饵之中。你可以给 AI 代理一笔别人看不见的预算，并设定它无法突破的每日限额。账户签名采用后量子算法。

本项目为 BNB Chain Privacy Hackathon（BNB Chain 隐私黑客松，2026 年 12 月 15 日至 2027 年 1 月 15 日）而开发，参加 Zama 组别。

> **现状：合约已部署到 BNB Chain；应用仍是本地演示。** 合约已在主网上（地址见下文），但网站连接的是本地链，其中有两个部分是替代品。详见[哪些是真实的，哪些是替代品](#what-is-real-and-what-is-a-stand-in)。未经审计。只使用测试资金。

## 功能

| 你想要 | 实际发生的事 | 链上能看到什么 |
|---|---|---|
| 私密地持有美元 | 把公开代币兑换成对应的加密版本（ERC-7984，Zama） | 只在兑换时看到一次金额，之后什么也看不到。 |
| 向别人付款 | 付款会发往 4 个新的一次性账户。其中一个存有这笔钱，另外三个存的是加密的零，属于其他用户。 | 你的钱包向 4 个账户付了款。看不出哪一个是真的，看不出金额，也看不出任何一个账户属于谁。 |
| 收款 | 你的设备会扫描公开的公告，并认出其中发给你的那些。 | 一个获取全部公告的请求，每位用户发出的都一样。 |
| 花掉收到的钱 | 一次性账户用自己的后量子密钥签名。中继方代为提交，并从随付款附带的一小笔 BNB 手续费备用金中获得补偿。 | 有一个中继方提交了一些内容。你的钱包不会出现。 |

## 有何不同

- **不使用 BN254。** 目前 BNB 上的隐私资金池依赖建立在某条曲线上的 SNARK，而以太坊基金会已在 2026 年 12 月指出这条曲线达不到安全标准。本设计不使用 SNARK，也不需要可信设置。金额的隐藏来自 Zama 的加密，持有人的隐藏来自一次性账户，关联的隐藏来自诱饵。
- **后量子账户。** 每个一次性账户都由一把 ML-DSA-65 密钥（FIPS 204）控制，并由 BNB 新增的 `0x71` 预编译合约验证（BEP-736，2026 年 12 月 21 日起在测试网上提供）。收款方密钥的派生方式，能让标准的、未经修改的验证器接受它们。
- **直接使用 Zama 的代币，无需改动。** 诱饵是金额为零的加密转账，而 Zama 的代币标准使它们与真实转账无法区分。

完整的设计、威胁模型和已有的相关工作见 [LAYER-DESIGN.md](LAYER-DESIGN.md)。密钥派生的规范见 [DESIGN.md](DESIGN.md)。

## 代理钱包

`contracts/src/AgentAllowance.sol` 为 AI 代理保管一笔预算。持有人用私密美元为它注资，并设定每日限额。余额、限额和每一笔金额都是加密的，限额检查也是在加密的数字上进行。超出限额的付款不会失败，而是发送一个加密的零，因此链上无法看出限额已被触及。持有人可以查看自己的代理做过的每一件事，可以暂停它，也可以把钱取回。

`agent/` 是一个小型工具服务器（MCP），为任何代理提供四个工具：`wallet_balance`、`wallet_pay`、`wallet_received`、`wallet_history`。详见 [agent/README.md](agent/README.md)。

代理特有的限制：

- 代理的签名地址、它付款的时间，以及它付款所到的一次性账户都是公开的。暂停开关也是公开的。
- “一天”是固定的 24 小时窗口，因此代理可以在窗口结束前花掉一份限额，在窗口结束后马上再花掉一份。
- 已拦截的付款仍会让代理付出网络手续费和 BNB 手续费备用金，收款方也仍会收到一条声称有该金额的备注。收款方必须以余额为准，而不是以备注为准。
- 代理收到的钱会进入它自己的一次性账户，不受持有人所设限额的约束。
- 额度的代理地址无法更改。如果密钥泄露：先暂停，再取回资金，然后新建一个。
- 在应用中，代理的密钥在浏览器内生成和保存，“测试付款”功能代替代理执行操作。真正的代理使用工具服务器。

## 已部署到 BNB Chain（主网，链 ID 56）

2026 年 12 月 19 日由 `0xc2A6aFF6C3b6db529Ce1989E6cBf7152efE3f2Ad` 部署。**未经审计。** 这些代币只是替代品，水龙头对所有人开放，没有任何价值；请勿向这些合约发送真实资产。

| 合约 | 地址 |
|---|---|
| MetaRegistry | [`0xAF0e4e21876BAA1aaE6C275AD95352E0fA63F9f1`](https://bscscan.com/address/0xAF0e4e21876BAA1aaE6C275AD95352E0fA63F9f1) |
| Announcer | [`0x53884Fe43Df6eF39373a37E0EA30D7D5efd5f199`](https://bscscan.com/address/0x53884Fe43Df6eF39373a37E0EA30D7D5efd5f199) |
| StealthAccountFactory | [`0x9890a6F53dFbf27B908A0B070f8a89Fa2BbdbB70`](https://bscscan.com/address/0x9890a6F53dFbf27B908A0B070f8a89Fa2BbdbB70) |
| SendRouter | [`0x7196Ed4329D798F6628a5BABe8700422b10D0B40`](https://bscscan.com/address/0x7196Ed4329D798F6628a5BABe8700422b10D0B40) |
| AgentAllowance | [`0xbcD6C4BCbD00AB7e8Da0641DeE5372B04CEd0bC2`](https://bscscan.com/address/0xbcD6C4BCbD00AB7e8Da0641DeE5372B04CEd0bC2) |
| BatchSwap | [`0x329a76AD511221A1A400d27C01F06BB4128C98bb`](https://bscscan.com/address/0x329a76AD511221A1A400d27C01F06BB4128C98bb) |
| 测试美元（tUSD） | [`0x763f924659634BB1de18d07b31b07389B68a10B5`](https://bscscan.com/address/0x763f924659634BB1de18d07b31b07389B68a10B5) |
| 保密测试美元（ctUSD） | [`0x067A804Cf8f84793146287c7328E1006833E812a`](https://bscscan.com/address/0x067A804Cf8f84793146287c7328E1006833E812a) |
| 测试资金池（tUSD/tAAPL） | [`0xd70DF5052BE47113136c7b644F2B64D17CbD9Cde`](https://bscscan.com/address/0xd70DF5052BE47113136c7b644F2B64D17CbD9Cde) |

完整列表（包括三种替代股票）见 [app/src/deployment.mainnet.json](app/src/deployment.mainnet.json)。

目前在主网上哪些可用，哪些不可用：

- Zama 的合约已在 BNB Chain 上线，因此加密代币、4 个输出的发送和代理额度都可以运行。首次加密存入已在一份主网副本上演练过；除部署之外，主网本身没有发送过任何交易。
- **从一次性账户花钱在主网上还不能用。** 这需要 `0x71` 后量子验证器，而它在主网上尚未启用。
- **网站还没有使用这些合约。** 它仍然连接本地链。要接上主网合约，需要 Zama 真正的加密 SDK 和钱包连接功能。
- 尚未部署到 BNB 测试网。黑客松的 Zama 组别要求在测试网上运行，所以这项部署仍未完成。

## 运行

需要 Node 24+ 和 [Foundry](https://getfoundry.sh)（用于本地链）。

```sh
npm install
npm run demo:chain   # 终端 1：本地链、合约、中继方
npm run demo:app     # 终端 2：Web 应用，地址 http://localhost:5312
```

在应用中：发布你的收款密钥（会收到一笔 250 测试美元的欢迎付款，隐藏在三个诱饵之中），把一部分公开美元转为私密，向一位联系人付款，然后通过中继方从一个收到款项的账户花钱。底部面板显示链上观察者能看到的内容，他们无法推断的部分用黑条遮盖。

## 测试

```sh
npm run test:sdk         # 6 项测试：密钥派生、签名、备注
npm run test:e2e         # 13 项测试：在本地链上测试扫描、中继、加密路径和代理额度
npm test -w agent        # 6 项测试：代理钱包工具服务器
cd contracts && forge soldeer install && cd ..
npm run test:contracts   # 59 项测试：账户、带诱饵的发送路由合约、批量兑换、代理额度（39 项，含攻击测试）
```

<a id="what-is-real-and-what-is-a-stand-in"></a>

## 哪些是真实的，哪些是替代品

| 部分 | 本地演示 | BNB 测试网 |
|---|---|---|
| 合约（账户、路由合约、代币封装合约、批量兑换） | 真实 | 相同的代码。部署已写成脚本（`contracts/deploy.sh`），并在分叉链上演练过。**尚未部署。** |
| 后量子密钥派生、签名、扫描 | 真实，在浏览器中运行 | 相同 |
| `0x71` 签名检查 | **替代品。** 一个模拟合约，重复真实验证器在链下运行得出的结果。 | 2026 年 12 月 21 日起为真实版本。**在此之前我们未曾测试。** |
| Zama 的网络 | **替代品。** Zama 自己的本地测试环境：合约和句柄相同，但节点可以读取金额。 | 真实加密。应用中负责加密和读取的两个函数会换成 Zama 的中继方 SDK。**尚未接入。** |
| 钱包 | 由演示脚本写入的一次性密钥 | 已连接的钱包。**尚未开发。** |

因此，目前的演示证明了合约、证明、诱饵、扫描和中继能够配合运作。它还不能证明在真实节点运营者面前的隐私，因为在本地，金额按设计就是可读的。

## 已知限制

- **从收到款项的账户继续付款时没有诱饵。** 只有从钱包付款时才会加入诱饵。花钱这个动作本身就是观察者可以利用的信号；掩护性支出已有设计，但尚未开发。
- **第一次兑换是公开的。** 把公开美元兑换成私密美元时，金额会显示一次。
- **用户群小。** 注册用户少时，诱饵的持有人会重复出现。
- **隐身密钥派生没有形式化证明**，也未经审计。相关注意事项见 DESIGN.md。
- **在测试网上读取一次性账户的余额**，需要 Zama 的解密服务接受一个调用 `0x71` 的合约签名。未经测试。
- 批量兑换在合约和测试中可以运行，但没有界面。面向审计方的披露功能已有设计，尚未开发。

## 目录结构

```
sdk/        密钥派生、扫描器、发送构建器、中继方客户端
contracts/  Solidity (Foundry): StealthAccount, SendRouter, ConfidentialWrapper, BatchSwap
agent/      为 AI 代理提供私密钱包的工具服务器
relayer/    HTTP 中继方、本地演示链、端到端测试
app/        Web 应用 (Vite, React, viem)
```

## 链接

- 网站：[wraithbnb.com](https://wraithbnb.com)。线上页面展示产品和文档；在测试网部署完成之前，钱包和代理界面需要在你自己的电脑上运行本地链才能使用。
- X：[@WraithBNB](https://x.com/WraithBNB)
- 代码：[github.com/brouiht-ui/wraith](https://github.com/brouiht-ui/wraith)
- 黑客松：[HackQuest 上的 BNB Chain Privacy Hackathon](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon)，Zama 组别

Wraith 与 Wraith Protocol 无关，后者是其他链上另一个独立的隐身地址项目。

## 许可证

MIT。见 [LICENSE](LICENSE)。
