# 黑客松参赛提交

[English](SUBMISSION.en.md)

Wraith 参加 HackQuest 上的 BNB Chain Privacy Hackathon（BNB Chain 隐私黑客松），Zama 组别。[Zama 组别的截止时间](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon)为 2027 年 1 月 15 日 23:59 UTC。最后更新于 2026 年 12 月 20 日。

## 链接

| 链接 | 位置 | 状态 |
|---|---|---|
| HackQuest 项目页 | [HackQuest 上的 WraithBNB](https://www.hackquest.io/projects/WraithBNB-Vlbnv1) | 已登记 |
| 项目代码库 | [github.com/brouiht-ui/wraith](https://github.com/brouiht-ui/wraith) | 公开 |
| 应用网站 | [wraithbnb.com](https://wraithbnb.com) | 已在 BNB Chain 主网（链 ID 56）上线。需要加密或读取金额的步骤还在等 Zama API 密钥；见[未完成事项](#open-items) |
| X 账号 | [@WraithBNB](https://x.com/WraithBNB) | 已开通 |
| 介绍产品的 X 帖文 | [x.com/WraithBNB](https://x.com/WraithBNB/status/2134217806220755408) | 已发布 |
| 视频介绍 | [x.com/WraithBNB](https://x.com/WraithBNB/status/2134217806220755408) | HackQuest 提交中的介绍链接即这则 X 帖文 |

## Zama 组别的要求

| 要求 | 状态 |
|---|---|
| 使用 Zama 的保密代币 | 是：ERC-7984 封装合约、发送路由合约、代理额度、批量兑换 |
| 在 BNB 测试网上运行 | **否。** 合约部署在 BNB Chain 主网上，Zama 的合约也已在主网上线。测试网部署已写成脚本（`contracts/deploy.sh`）并在分叉链上演练过，但尚未执行 |
| 可在线使用的 Web 演示 | 是：[wraithbnb.com](https://wraithbnb.com)，连接主网。加密步骤还在等 Zama API 密钥 |
| 完整展示隐私方面的好处 | 本地可以，使用的是替代加密。主网上还不行：发送需要 API 密钥，从一次性账户花钱需要 `0x71` 预编译合约 |

## 已完成的部分

- **合约**（`contracts/`，81 项测试）：一次性账户及其工厂合约、注册表和公告合约、4 个输出的发送路由合约、保密代币封装合约、批量兑换，以及 `AgentAllowance`（占其中 39 项测试；攻击测试发现并修复了两个漏洞，一个是通过手续费备用金调用发生的重入，另一个是缺少解密权限）。
- **SDK**（`sdk/`）：后量子密钥派生和签名、扫描器、发送构建器、中继方客户端、代理额度客户端（`sdk/src/agent.ts`）。
- **Web 应用**（`app/`）：连接浏览器钱包，铸造 tUSD（任何人都能铸造的替代代币），把它转为私密，发布收款密钥，以四个输出发送，显示收件箱，并提供代理界面。`app/src/agents.ts` 直接读写已部署的 `AgentAllowance` 合约：创建代理钱包、为它注资、设定每日限额、暂停、取回资金，以及做一次测试付款。
- **代理工具服务器**（`agent/`）：一个 MCP 服务器，提供四个钱包工具。它只能连接本地演示链运行。
- **中继方**（`relayer/`）：代为提交从一次性账户发出的支出。它只随本地演示运行。

## 主网部署（12 月 19 日）

合约已部署到 BNB Chain 主网（链 ID 56）。地址见 [README](README.md#已部署到-bnb-chain主网链-id-56) 和 [`app/src/deployment.mainnet.json`](app/src/deployment.mainnet.json)。这些代币只是替代品，没有任何价值；合约未经审计。

<a id="open-items"></a>

## 未完成事项

- **Zama API 密钥（需要由人处理）。** 在主网上，加密金额要经过 Zama 的中继方，由网站的 `/zama` 服务器函数转发，而这个函数从托管平台读取 `ZAMA_API_KEY`。设置好之前，线上网站中所有需要加密或读取金额的步骤都会失败。
- **主网上的 `0x71`。** 这个预编译合约（BEP-736）在 BNB 主网上尚未启用，所以从一次性账户花钱的功能在主网上已关闭。它将于 2026 年 12 月 21 日 06:30 UTC 登陆 BNB 测试网，这是首次可以在链上测试真实后量子签名、以及 Zama 对一次性账户解密的机会。
- **BNB 测试网。** Zama 组别要求在 BNB 测试网上运行。目前尚未部署到测试网。
- **没有托管中继方**，代理工具服务器也只能在本地运行。
- **视频。** 介绍链接为上述 X 帖文，尚未另外制作 3 分钟视频。
- **尚未开发：** 兑换界面、面向审计方的披露功能、掩护性支出。尚未测量：在 4 个输出的 `pay` 上 Zama 的单笔交易计算上限。

## 提交给 HackQuest 的项目信息

**项目页** — [hackquest.io/projects/WraithBNB-Vlbnv1](https://www.hackquest.io/projects/WraithBNB-Vlbnv1)

**X 账号** — [@WraithBNB](https://x.com/WraithBNB)

**名称** — Wraith。其他链上有一个名为 Wraith Protocol 的项目，与本项目无关。

**组别** — Zama — Confidential Onchain Finance

**一句话简介** — 在 BNB Chain 上向一次性账户发送保密付款。

**类别** — 支付、钱包基础设施、隐私

**标志** — [项目标志](app/public/mark.png)

### 问题与目标用户

从公开钱包向承包商付款，可能暴露对方的收费标准，也让重复付款很容易被追踪。即使代币隐藏了金额，反复出现的地址仍可能让人认出收款方。我们希望钱包开发者能够同时保护一笔付款的这两个方面。

### 产品

Wraith 把保密代币与全新的收款账户结合起来。付款方把测试美元兑换成对应的保密版本。每一笔钱包付款都会产生四个顺序打乱的输出。一个承载付款，三个承载加密的零。四个输出收到的手续费备用金相同。收款方在本地扫描公告，并签署一笔后续付款，交由中继方提交。持有人还可以给 AI 代理一个钱包，余额和每日限额都是加密的。

### 如何使用 Zama

付款路由合约处理的是加密的 ERC-7984 金额。代币合约更新余额时，不需要应用公布每个输出的金额。预期的访问策略让持有人可以解密自己的余额，让转账参与方可以读取自己的转账金额。由于付款方可能写下不准确的备注，钱包会对照余额核实收到的金额。

### 哪些信息仍然公开

最初的兑换金额、发送账户、代币合约、交易时间、输出地址和手续费备用金仍然可见。之后的一次支出可能透露哪个输出存有资金。经中继方提交的支出目前只有一个输出。在本地演示中，任何运行测试节点的人都能读取金额。本设计不提供任何匿名性保证。

### 实现与完成程度

Solidity、Foundry、OpenZeppelin Confidential Contracts、Zama FHEVM、TypeScript、React、Vite 和 viem。SDK 使用 ML-KEM-768 来发现付款，使用 ML-DSA-65 来签名。自定义的派生方案属于实验性质，未经审计。合约已部署到 BNB Chain 主网，网站通过浏览器钱包连接这些合约运行。主网上的加密金额要经过 Zama 的中继方，需要先设置好网站的 API 密钥。原生签名验证（`0x71`）在主网上尚未启用，所以从一次性账户花钱，以及这些账户的授权解密，目前只在本地演示中展示；本地演示使用本地 FHE 测试环境和替代验证器。代币只是替代品，没有任何价值。

### 复现步骤

在线上网站：打开 [wraithbnb.com](https://wraithbnb.com)，用浏览器钱包连接 BNB Chain，铸造 tUSD，把它转为私密，并发布收款密钥。发送和代理界面需要托管平台上已设置 Zama API 密钥。要走完整个流程，请按照 [README](README.md#运行) 启动本地链和应用。发布收款密钥，查看收到的测试付款，然后把四个公开输出与你的收件箱对照。兑换测试美元并检查一次发送。从一个收到款项的账户继续付款，并查看中继方的记录。各项限制请参阅[设计说明](LAYER-DESIGN.md)。

## X 介绍帖文草稿

1/ 在链上向承包商付款，可能泄露对方的收费标准，并把几个月的付款串联起来。Wraith 把加密金额与每笔付款专用的新收款账户结合起来。合约已在 BNB Chain 上，网站在 https://wraithbnb.com

2/ 钱包的一次发送会产生四个输出。一个承载付款，其余的承载加密的零。每个输出收到的手续费备用金相同。收款方在自己的设备上扫描公告。

3/ 公开账本仍会显示地址和时间。之后的支出可能留下线索。代币只是替代品，没有任何价值；合约未经审计；从一次性账户花钱还要等主网启用 0x71 预编译合约。
