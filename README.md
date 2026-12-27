<p align="center"><img src="brand/banner-agents.png" alt="Wraith：BNB Chain 上为 AI 代理而设的私密余额。" width="100%"></p>

# Wraith

[English](README.en.md)

**BNB Chain 上为个人和 AI 代理而设的私密余额。**

[网站](https://wraithbnb.com) · [X：@WraithBNB](https://x.com/WraithBNB) · [GitHub](https://github.com/brouiht-ui/wraith) · [BNB Chain Privacy Hackathon](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon) · [HackQuest 项目页](https://www.hackquest.io/projects/WraithBNB-Vlbnv1) · [设计文档](LAYER-DESIGN.md) · [参赛提交](SUBMISSION.md)

在 BNB Chain 上持有和发送资金时，金额是加密的，收款方是一个全新的一次性账户，没有人能把它和收款方本人联系起来，而且每一笔付款都隐藏在诱饵之中。你可以给 AI 代理一笔别人看不见的预算，并设定它无法突破的每日限额。账户签名采用后量子算法。

本项目为 BNB Chain Privacy Hackathon（BNB Chain 隐私黑客松，2026 年 12 月 15 日至 2027 年 1 月 15 日）而开发，参加 Zama 组别。

> **现状：已在 BNB Chain 主网上线，网址 [wraithbnb.com](https://wraithbnb.com)，但有两处缺口。** 网站让浏览器钱包连接下文列出的主网合约。目前有两件事在主网上还不能用。加密金额要经过 Zama 的中继方，由网站的 `/zama` 服务器函数转发，而这个函数需要在托管平台上设置 Zama API 密钥；密钥设置好之前，线上网站中所有需要加密或读取金额的步骤都会失败。从一次性账户花钱需要 `0x71` 预编译合约，而它在 BNB 主网上尚未启用。详见[哪些是真实的，哪些是替代品](#what-is-real-and-what-is-a-stand-in)。未经审计。代币只是替代品，没有任何价值。

## 功能

| 你想要 | 实际发生的事 | 链上能看到什么 |
|---|---|---|
| 私密地持有美元 | 把公开代币兑换成对应的加密版本（ERC-7984，Zama） | 只在兑换时看到一次金额，之后什么也看不到。 |
| 向别人付款 | 付款会发往 4 个新的一次性账户。其中一个存有这笔钱，另外三个存的是加密的零，属于其他用户。 | 你的钱包向 4 个账户付了款。看不出哪一个是真的，看不出金额，也看不出任何一个账户属于谁。 |
| 收款 | 你的设备会扫描公开的公告，并认出其中发给你的那些。 | 一个获取全部公告的请求，每位用户发出的都一样。 |
| 给别人发一则私密留言 | 文字在你的浏览器里用收件人的后量子密钥（ML-KEM-768）封好，再经现有的公告合约发布。不涉及资金，主网现已可用。 | 你的钱包发过一则留言，以及发送时间。看不出发给谁，也看不出内容。 |
| 花掉收到的钱 | 一次性账户用自己的后量子密钥签名。中继方代为提交，并从随付款附带的一小笔 BNB 手续费备用金中获得补偿。 | 有一个中继方提交了一些内容。你的钱包不会出现。 |

## 有何不同

- **不使用 BN254。** 目前 BNB 上的隐私资金池依赖建立在某条曲线上的 SNARK，而以太坊基金会已在 2026 年 12 月指出这条曲线达不到安全标准。本设计不使用 SNARK，也不需要可信设置。金额的隐藏来自 Zama 的加密，持有人的隐藏来自一次性账户，关联的隐藏来自诱饵。
- **后量子账户。** 每个一次性账户都由一把 ML-DSA-65 密钥（FIPS 204）控制，并由 BNB 新增的 `0x71` 预编译合约验证（BEP-736，2026 年 12 月 21 日起在测试网上提供）。收款方密钥的派生方式，能让标准的、未经修改的验证器接受它们。
- **直接使用 Zama 的代币，无需改动。** 诱饵是金额为零的加密转账，而 Zama 的代币标准使它们与真实转账无法区分。

完整的设计、威胁模型和已有的相关工作见 [LAYER-DESIGN.md](LAYER-DESIGN.md)。密钥派生的规范见 [DESIGN.md](DESIGN.md)。

## 代理钱包

`contracts/src/AgentAllowance.sol` 为 AI 代理保管一笔预算。持有人用私密美元为它注资，并设定每日限额。余额、限额和每一笔金额都是加密的，限额检查也是在加密的数字上进行。超出限额的付款不会失败，而是发送一个加密的零，因此链上无法看出限额已被触及。持有人可以查看自己的代理做过的每一件事，可以暂停它，也可以把钱取回。

`agent/` 是一个小型工具服务器（MCP），为任何代理提供四个工具：`wallet_balance`、`wallet_pay`、`wallet_received`、`wallet_history`。它目前只能连接本地演示链运行。详见 [agent/README.md](agent/README.md)。

代理特有的限制：

- 代理的签名地址、它付款的时间，以及它付款所到的一次性账户都是公开的。暂停开关也是公开的。
- “一天”是固定的 24 小时窗口，因此代理可以在窗口结束前花掉一份限额，在窗口结束后马上再花掉一份。
- 已拦截的付款仍会让代理付出网络手续费和 BNB 手续费备用金，收款方也仍会收到一条声称有该金额的备注。收款方必须以余额为准，而不是以备注为准。
- 代理收到的钱会进入它自己的一次性账户，不受持有人所设限额的约束。
- 额度的代理地址无法更改。如果密钥泄露：先暂停，再取回资金，然后新建一个。
- 在应用中，代理的密钥在浏览器内生成和保存，“测试付款”功能代替代理执行操作。真正的代理使用工具服务器，而它目前只能在本地运行。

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

此地址上的 BatchSwap 是较早的版本。本仓库的源码已经修正：只接受部署时指定的代币，并且在有人直接于代币合约上完成解包时仍可结算；修正后的版本尚未部署。请勿用已部署的版本处理任何有价值的资产。部署之后，AgentAllowance 和 StealthAccountFactory 的源码也已加固（代理不能再把额度合约本身列为付款输出；工厂合约拒收无关的 BNB），BatchSwap 现在必须设定价格下限，并在兑换所得无法封装时退还整个批次。上表地址运行的仍是部署时的版本。

完整列表（包括三种替代股票）见 [app/src/deployment.mainnet.json](app/src/deployment.mainnet.json)。

目前在主网上哪些可用，哪些不可用：

- **网站使用的就是这些合约。** [wraithbnb.com](https://wraithbnb.com) 是主网版本：连接浏览器钱包，铸造 tUSD，把它转为私密，发布收款密钥，发送，并打开代理界面（创建代理钱包、为它注资、设定每日限额、暂停、取回资金）。
- **不需要加密的步骤现在就能用：** 连接钱包、铸造 tUSD、把它转为私密（这一步的金额本来就是公开的），以及发布收款密钥。
- **需要加密或读取金额的步骤还在等 API 密钥。** 发送、读取私密余额和代理界面都要通过网站的 `/zama` 服务器函数（`app/netlify/functions/zama.mts`）调用 Zama 的主网中继方。Zama 的中继方只回应带有 API 密钥的请求，而这个函数从托管平台的 `ZAMA_API_KEY` 设置中读取密钥。设置好之前，这些步骤会失败，并显示一条说明原因的提示。
- **从一次性账户花钱在主网上还不能用。** 这需要 `0x71` 后量子验证器（BEP-736），而它在主网上尚未启用。网站在主网上关闭了花钱功能。出于同样的原因，一次性账户还不能签名读取自己的余额，所以收件箱显示的是付款方备注中声称的金额，并标明未经核实。
- **主网上没有托管中继方。** `relayer/` 中的中继方只随本地演示运行。
- **代理工具服务器只能在本地运行。** 凡是没有 Zama 本地替代品的链，`agent/` 都会拒绝运行。
- 尚未部署到 BNB 测试网。网站上线之前，首次加密存入已在一份主网副本上演练过。

## 运行

线上网站不需要安装任何东西：用浏览器钱包在 BNB Chain 上打开 [wraithbnb.com](https://wraithbnb.com)，钱包里要有少量 BNB 支付网络手续费。

本地演示把所有部分都放在你自己的电脑上运行，包括主网目前缺少的两个部分（`0x71` 的替代品和中继方）。需要 Node 24+ 和 [Foundry](https://getfoundry.sh)（用于编译器和本地链）。

```sh
npm install
cd contracts && forge soldeer install && forge build && cd ..   # 只需一次：下载合约依赖，编译到 contracts/out
npm run demo:chain   # 终端 1：本地链、合约、中继方
npm run demo:app     # 终端 2：Web 应用，地址 http://localhost:5312
```

刚克隆下来的仓库必须先执行 `forge` 那一行。`contracts/dependencies/` 和 `contracts/out/` 不在仓库里，而演示链要从 `contracts/out/` 读取编译好的合约。

在本地应用中：发布你的收款密钥（会收到一笔 250 测试美元的欢迎付款，隐藏在三个诱饵之中），把一部分公开美元转为私密，向一位联系人付款，然后通过中继方从一个收到款项的账户花钱。底部面板显示链上观察者能看到的内容，他们无法推断的部分用黑条遮盖。

## 测试

```sh
cd contracts && forge soldeer install && forge build && cd ..   # 如果已在“运行”一节执行过，可以跳过
npm run test:sdk         # 35 项测试：格运算、密钥派生、签名、不可关联性、扫描、诱饵、中继客户端、私密留言
npm run test:e2e         # 25 项测试：在本地链上测试扫描、备注、中继、加密路径和代理额度
npm test -w agent        # 11 项测试：代理钱包工具服务器
npm run test:contracts   # 81 项测试：账户、带诱饵的发送路由合约、批量兑换、代理额度（40 项，含攻击测试）
```

只有 `test:sdk` 不需要先编译合约。端到端测试和代理测试要读取 `contracts/out/`，合约测试则需要依赖。

<a id="what-is-real-and-what-is-a-stand-in"></a>

## 哪些是真实的，哪些是替代品

| 部分 | 本地演示 | wraithbnb.com（BNB Chain 主网） |
|---|---|---|
| 合约（账户、路由合约、代币封装合约、代理额度、批量兑换） | 真实 | 相同的代码，已部署。地址见上文。 |
| 后量子密钥派生、签名、扫描 | 真实，在浏览器中运行 | 相同 |
| `0x71` 签名检查 | **替代品。** 一个模拟合约，重复真实验证器在链下运行得出的结果。 | **主网上尚未启用。** 从一次性账户花钱的功能已关闭。2026 年 12 月 21 日起在 BNB 测试网上提供；我们未曾测试。 |
| Zama 的网络 | **替代品。** Zama 自己的本地测试环境：合约和句柄相同，但节点可以读取金额。 | 真实加密，经过 Zama 的中继方和网站的 `/zama` 服务器函数。**需要在托管平台上设置 Zama API 密钥；设置好之前，加密和读取的步骤都会失败。** |
| 钱包 | 由演示脚本写入的一次性密钥 | 已连接的浏览器钱包 |
| 中继方 | 在你的电脑上运行 | **没有托管。** |
| 代币 | 替代品 | 任何人都能铸造的替代品。没有任何价值。 |
| 代理工具服务器（`agent/`） | 可用 | **只能在本地运行。** 网站上的代理界面用的则是主网合约，并和其他加密步骤一样，还在等 API 密钥。 |

因此，本地演示证明了合约、证明、诱饵、扫描和中继能够配合运作。它不能证明在真实节点运营者面前的隐私，因为在本地，金额按设计就是可读的。主网版本使用真实加密，但加密步骤还在等 API 密钥，花钱步骤还在等 `0x71`，所以完整的流程目前只在本地展示过。

## 已知限制

- **从收到款项的账户继续付款时没有诱饵。** 只有从钱包付款时才会加入诱饵。花钱这个动作本身就是观察者可以利用的信号；掩护性支出已有设计，但尚未开发。
- **第一次兑换是公开的。** 把公开美元兑换成私密美元时，金额会显示一次。
- **用户群小。** 诱饵是从其他已注册用户中随机抽取的，可能重复。用户少时，同一批持有人会反复出现；在线上网站，如果没有其他人注册，诱饵会发给收款方自己的密钥，这样能隐藏金额，但不能隐藏收款方。
- **隐身密钥派生没有形式化证明**，也未经审计。相关注意事项见 [DESIGN.md](DESIGN.md)。
- **在公开网络上读取一次性账户的余额**，需要 Zama 的解密服务接受一个调用 `0x71` 的合约签名。未经测试。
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

- 网站：[wraithbnb.com](https://wraithbnb.com)。连接上文的 BNB Chain 主网合约运行。需要加密或读取金额的步骤还在等托管平台上的 Zama API 密钥。
- X：[@WraithBNB](https://x.com/WraithBNB)
- 代码：[github.com/brouiht-ui/wraith](https://github.com/brouiht-ui/wraith)
- 黑客松：[HackQuest 上的 BNB Chain Privacy Hackathon](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon)，Zama 组别。项目页：[HackQuest 上的 WraithBNB](https://www.hackquest.io/projects/WraithBNB-Vlbnv1)

Wraith 与 Wraith Protocol 无关，后者是其他链上另一个独立的隐身地址项目。

## 许可证

MIT。见 [LICENSE](LICENSE)。
