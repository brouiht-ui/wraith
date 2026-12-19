import { useEffect, useRef } from "react";
import "./hero.css";
import { t, tl } from "./i18n.tsx";

const sequence = [
  "Read receiving key", "Derive one-time account", "Generate three decoys",
  "Shuffle four outputs", "Encrypt transfer amounts", "Route payment",
  "Scan announcements", "Check received balance",
];

export default function LedgerHero({ paused }: { paused: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const control = useRef<((value: boolean) => void) | null>(null);
  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const mark = new Image();
    const sheet = document.createElement("canvas");
    const ink = sheet.getContext("2d")!;
    let frame = 0, last = 0, time = 0, stopped = false, size = 0, pitch = 0;
    let previousY = window.scrollY, impulse = 0, drift = 0;
    let pointer = -2, focus = -2;

    const terminal = document.querySelector<HTMLElement>(".terminal")!;
    let originX = 0, originY = 0, distance = 1;
    function place() {
      const t = Math.min(1, Math.max(0, window.scrollY / distance));
      if (reduced.matches || stopped) {
        canvas.style.transform = "translate(" + originX + "px," + (originY - window.scrollY) + "px)";
        canvas.style.opacity = "1";
        return;
      }
      const mix = t * t * (3 - 2*t);
      canvas.style.transform = "translate(" + originX*(1-mix) + "px," + (originY*(1-mix)-window.scrollY*(1-mix)*.36) + "px) scale(" + (1+mix*.65) + ")";
      canvas.style.opacity = String(1 - .89 * Math.min(1,t*1.65));
    }
    function draw() {
      if (!ctx || !size) return;
      const t = reduced.matches ? 1.4 : time;
      const scan = (t / 4.8 + .12) % 1;
      ctx.clearRect(0, 0, size, size);
      for (let y = 0; y < size; y += pitch) {
        const v = y / size;
        const beam = Math.exp(-Math.pow((v - scan) * 13, 2));
        const hover = Math.exp(-Math.pow((v - focus) * 9, 2));
        const wave = Math.sin(v*11 - t*1.65 + drift);
        const shift = (wave*.013 + Math.sin(v*19+t)*.006 + beam*.045 + hover*.055) * size;
        const height = Math.min(pitch,size-y);
        // The second half of the glyph atlas repeats, so every row can glide continuously.
        const start = ((size * (.19 + t * (.055 + .02*Math.cos(v*10))) + shift) % size + size) % size;
        ctx.globalAlpha = Math.min(1,.66 + .14*wave + .38*beam + .24*hover);
        ctx.drawImage(sheet, start,y,size,height,0,y,size,height);
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "destination-in";
      ctx.drawImage(mark,0,0,size,size);
      ctx.globalCompositeOperation = "source-atop";
      ctx.fillStyle = "#ff4837";
      ctx.fillRect(.89*size,0,.11*size,.15*size);
      ctx.globalCompositeOperation = "source-over";
    }
    function tick(now: number) {
      frame = requestAnimationFrame(tick);
      const dt = last ? Math.min(64,now-last) : 16;
      last = now;
      impulse += (window.scrollY - previousY) * .0035;
      previousY = window.scrollY;
      const delta = impulse * (1-Math.exp(-dt/170));
      impulse -= delta;
      drift += delta;
      focus += (pointer-focus)*(1-Math.exp(-dt/90));
      time += dt/1000;
      draw();
    }
    function sync() {
      cancelAnimationFrame(frame);
      last = 0;
      previousY = window.scrollY;
      place();
      draw();
      if (size && !stopped && !reduced.matches && !document.hidden) frame = requestAnimationFrame(tick);
    }
    function layout() {
      if (!mark.naturalWidth || !canvas.clientWidth) return;
      const box = terminal.getBoundingClientRect();
      distance = Math.max(innerHeight*.85,box.top+window.scrollY+box.height*.7);
      originX = box.left + box.width/2 - document.documentElement.clientWidth/2;
      originY = box.top + window.scrollY + box.height/2 + 19 - innerHeight/2;
      place();
      const dpr = Math.min(2,window.devicePixelRatio);
      size = Math.round(canvas.clientWidth*dpr);
      canvas.width = canvas.height = sheet.height = size;
      sheet.width = size*2;
      const fontSize = Math.round(Math.max(10,canvas.clientWidth/38)*dpr);
      pitch = Math.round(fontSize*1.05);
      ink.font = 'bold ' + fontSize + 'px Consolas, monospace';
      ink.textBaseline = "middle";
      const chars = "#%#@#X+#";
      for (let y=0, row=0; y<size; y+=pitch,row++) {
        const cols = Math.round(size/(fontSize*.64));
        for (let x=0; x<cols; x++) {
          const index=(row*5+x+Math.floor(x/9))%chars.length;
          ink.fillStyle = (x+row*3)%23 === 0 ? "#fd4736" : "#f2f1e9";
          ink.fillText(chars[index]!, x*size/cols,y+pitch/2);
        }
      }
      ink.drawImage(sheet,0,0,size,size,size,0,size,size);
      sync();
    }
    function move(e:PointerEvent) {
      const r=canvas.getBoundingClientRect();
      pointer = e.clientX < r.left || e.clientX > r.right ? -2 : (e.clientY-r.top)/r.height;
    }
    const observer = new ResizeObserver(layout);
    observer.observe(canvas);
    observer.observe(terminal);
    observer.observe(terminal.parentElement!);
    document.fonts.addEventListener("loadingdone",layout);
    window.addEventListener("resize",layout);
    window.addEventListener("scroll",place,{passive:true});
    mark.onload=layout;
    mark.src="/ledger-mark.png";
    control.current = value => {stopped=value;sync()};
    window.addEventListener("pointermove",move,{passive:true});
    document.addEventListener("visibilitychange",sync);
    reduced.addEventListener("change",sync);
    return () => {
      mark.onload=null;
      observer.disconnect();
      document.fonts.removeEventListener("loadingdone",layout);
      window.removeEventListener("resize",layout);
      window.removeEventListener("scroll",place);
      control.current=null;
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove",move);
      document.removeEventListener("visibilitychange",sync);
      reduced.removeEventListener("change",sync);
    };
  },[]);
  useEffect(()=>{control.current?.(paused)},[paused]);
  return <div className="ledgerHero" aria-hidden="true"><canvas ref={ref}/></div>;
}

export function Landing({paused, toggle, network}: {paused:boolean;toggle:()=>void;network:string}) {
  return <section className="landing" aria-labelledby="headline">
    <div className="pitch">
      <h1 id="headline">{tl("Private\npayments\non BNB")}<span>{t(".")}</span></h1>
      <p>{t("Private balances for people and AI agents. Pay a fresh account each time, hide the amount, and give an agent a budget nobody can see.")}</p>
      <div className="pitchLinks"><a href="#balance">{t("Open wallet")}</a><a href="#agents">{t("Agent wallets")}</a><a href="#project">{t("How it works")}</a></div>
    </div>
    <div className="terminal">
      <div className="prompt"><span>&gt;</span> {t("payment simulation")}<i/></div>
      <div className="codeRows" aria-hidden="true">{Array.from({length:24},(_,i)=>
        <div key={i} style={{paddingLeft:(i%6)*3+"%"}}>
          {Array.from({length:2+i%4},(_,j)=><i key={j} style={{width:5+(i*7+j*11)%16+"%"}} />)}
        </div>)}</div>
      <div className="beam" aria-hidden="true"/>
      <button className="motion" type="button" onClick={toggle} aria-label={paused?t("Play animation"):t("Pause animation")}>{paused?"▶":"Ⅱ"}</button>
    </div>
    <ol className="sequence" aria-label={t("Illustrated payment flow")}>
      {sequence.map((s,i)=><li key={s} style={{animationDelay:i*0.6+"s"}}><span>00{i+1}</span>{t(s)}</li>)}
    </ol>
    <div className="specs">
      <dl>
        <div><dt>{t("Type")}</dt><dd>{t("Payments for people and AI agents")}</dd></div>
        <div><dt>{t("Track")}</dt><dd>{t("Zama / BNB Privacy Hackathon")}</dd></div>
        <div><dt>{t("Token")}</dt><dd>ERC-7984</dd></div>
        <div><dt>{t("Network")}</dt><dd>{network}</dd></div>
      </dl>
      <a href="#balance" aria-label={t("Scroll to wallet")}><span>↓</span><span>↓</span><span>↓</span></a>
    </div>
  </section>;
}
