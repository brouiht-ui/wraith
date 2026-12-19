// Simplified Chinese for this part of the site. Keys are the English strings passed to t().
const zh: Record<string, string> = {
  // document title and description (index.html carries the same Chinese text)
  "Wraith — private balances for BNB Chain": "Wraith — BNB 链上的私密余额",
  "Private balances for people and AI agents on BNB Chain. Encrypted amounts, post-quantum one-time accounts, agent budgets with a hidden daily limit.":
    "为个人与 AI 代理而设的 BNB 链私密余额。金额加密，一次性账户具备后量子安全，代理预算设有隐藏的每日限额。",

  // LedgerHero.tsx
  "Private\npayments\non BNB": "BNB 链上\n私密付款",
  "Private balances for people and AI agents. Pay a fresh account each time, hide the amount, and give an agent a budget nobody can see.":
    "为个人与 AI 代理而设的私密余额。每次付款都用全新账户，金额保持隐藏，还可以为代理设定一份外人看不到的预算。",
  "Open wallet": "打开钱包",
  "Agent wallets": "代理钱包",
  "How it works": "运作方式",
  "payment simulation": "付款模拟",
  "Play animation": "播放动画",
  "Pause animation": "暂停动画",
  "Illustrated payment flow": "付款流程示意",
  "Read receiving key": "读取收款密钥",
  "Derive one-time account": "派生一次性账户",
  "Generate three decoys": "生成 3 个诱饵",
  "Shuffle four outputs": "打乱 4 个输出",
  "Encrypt transfer amounts": "加密转账金额",
  "Route payment": "传送付款",
  "Scan announcements": "扫描公告",
  "Check received balance": "核对已收款余额",
  "Type": "类型",
  "Payments for people and AI agents": "面向个人与 AI 代理的付款",
  "Track": "组别",
  "Zama / BNB Privacy Hackathon": "Zama / BNB Privacy Hackathon",
  "Token": "代币",
  "Network": "网络",
  "Scroll to wallet": "滚动至钱包",

  // PixelMotion.tsx
  "Opening ledger": "正在打开账本",
  "Skip intro ↗": "跳过开场 ↗",
  "Payment design": "付款设计",
  "One payment": "一笔付款",
  "Four outputs.": "四个输出。",
  "One account receives the money. Three receive encrypted zeros. ": "1 个账户收到款项，另外 3 个收到加密的零。",
  "Compare all four in the ledger.": "在账本中对比这 4 个输出。",

  // ui.tsx
  "Something went wrong.": "出现问题。",
  "redacted in this view": "此视图下已遮盖",
  "Cover again": "重新遮盖",
  "Reveal value": "显示数值",
  "Reveal hidden value": "显示隐藏的数值",

  // lib.ts
  "Switch your wallet to {0} to continue.": "请先将钱包切换至 {0}，然后继续。",
  "No browser wallet found. Install MetaMask, or open this page inside a wallet app.": "找不到浏览器钱包。请安装 MetaMask，或在钱包应用内打开本页。",
  "The wallet did not share an account.": "钱包没有提供账户。",
  "The transaction was mined but reverted.": "交易已上链，但执行失败并被回滚。",
  "Encrypted amounts are not switched on here yet. The site is waiting for its Zama mainnet API key.": "这里尚未启用加密金额。网站仍在等待 Zama 主网 API 密钥。",
  "That address has not published a receiving key yet.": "该地址尚未发布收款密钥。",
  "Could not find that address's receiving key in the chain history.": "在链上记录中找不到该地址的收款密钥。",
  "There is nobody else registered to act as cover yet.": "暂时没有其他已注册的用户可作掩护。",
  "Spending from a one-time account is not open on this network yet.": "此网络暂未开放动用一次性账户内的款项。",
};
export default zh;
