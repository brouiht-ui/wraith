import { useEffect, useRef, useState } from "react";
import { t } from "./i18n.tsx";

const prefersQuiet = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// The counter measures the opening animation, independent of wallet or RPC state.
export function PixelIntro() {
  const [active, setActive] = useState(() => !prefersQuiet() && !location.hash && window.scrollY === 0);
  const surface = useRef<HTMLCanvasElement>(null);
  const counter = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!active) return;
    const c = surface.current!;
    const ctx = c.getContext("2d");
    if (!ctx) { setActive(false); return; }
    let frame = 0;
    const start = performance.now();
    const finish = () => setActive(false);
    const skip = (e: KeyboardEvent) => { if (e.key === "Escape" || e.key === "Tab") finish(); };
    function paint(now: number) {
      if (!ctx) return;
      const t = Math.min(1,(now-start)/1850);
      if (t >= 1 || prefersQuiet()) { finish(); return; }
      const cols = Math.max(12,Math.round(innerWidth/47)), side = innerWidth/cols;
      const rows = Math.ceil(innerHeight/side);
      if (c.width !== innerWidth || c.height !== innerHeight) {
        c.width = innerWidth;
        c.height = innerHeight;
      }
      ctx.clearRect(0,0,c.width,c.height);
      for (let x=0;x<cols;x++) {
        const delay = .1*Math.sin(x*2.7)+.09*(x/cols);
        const edge = (t-.72-delay)*5;
        for (let y=0;y<rows;y++) {
          const code = (x*89+y*59+x*y*7)%101;
          const d = y/rows - edge + .22*(code/101);
          if (d<0) continue;
          ctx.fillStyle = d<.09 ? (code%4===0 ? "#da3a2a" : "#222") : "#0a0a0a";
          ctx.fillRect(Math.floor(x*side),Math.floor(y*side),Math.ceil(side)+1,Math.ceil(side)+1);
        }
        if (t<.67) {
          const y = Math.floor((t*1.5 + (x*37%61)/61) * (rows+3))%(rows+3);
          ctx.fillStyle = ["#eee","#ca3225","#575757","#e8e7e1"][x%4]!;
          ctx.fillRect(x*side,y*side,side,side);
          if (x%5===1) ctx.fillRect(x*side,(y-1)*side,side,side);
        }
      }
      if (counter.current) counter.current.textContent = String(Math.min(100,Math.round(t*153))).padStart(3,"0")+"%";
      frame=requestAnimationFrame(paint);
    }
    paint(start);
    window.addEventListener("keydown",skip);
    window.addEventListener("scroll",finish,{once:true});
    const timeout=setTimeout(finish,2100);
    return () => {
      clearTimeout(timeout);
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown",skip);
      window.removeEventListener("scroll",finish);
    };
  },[active]);
  if (!active) return null;
  return <div className="boot">
    <canvas ref={surface} aria-hidden="true"/>
    <div role="status">{t("Opening ledger")} <span aria-hidden="true" ref={counter}/></div>
    <button onClick={()=>setActive(false)}>{t("Skip intro ↗")}</button>
  </div>;
}

export function Statement({paused}:{paused:boolean}) {
  const scene=useRef<HTMLElement>(null);
  useEffect(()=>{
    const section=scene.current!;
    const canvas=section.querySelector("canvas")!;
    const ctx=canvas.getContext("2d");
    if(!ctx || paused) return;
    let frame=0;
    function draw() {
      frame=0;
      if (!ctx || prefersQuiet()) return;
      const box=section.getBoundingClientRect();
      if (box.top>innerHeight || box.bottom<0) return;
      const progress=Math.min(1,Math.max(0,(innerHeight*.6-box.top)/(box.height-innerHeight*.4)));
      const w=canvas.clientWidth,h=canvas.clientHeight;
      if(!w || !h) return;
      if(canvas.width!==w || canvas.height!==h) {canvas.width=w;canvas.height=h}
      ctx.clearRect(0,0,w,h);
      const cell=w>650?10:7;
      for(let i=0;i<190;i++) {
        const a=i*2.4+progress*4;
        const radius=(.28+.09*Math.sin(i*3.1+progress*11))*(.86+.14*Math.cos(progress*8));
        const x=Math.round(w*(.5+radius*Math.cos(a))/cell);
        const y=Math.round(h*(.5+radius*Math.sin(a*2+progress*4))/cell);
        ctx.fillStyle=i%6===0?"#eb4537":i%3===0?"#ededed":"#666";
        ctx.globalAlpha=.16+.72*((i*23)%67)/67;
        ctx.fillRect(x*cell,y*cell,cell-1,cell-1);
      }
    }
    const schedule=()=>{if(!frame) frame=requestAnimationFrame(draw)};
    const bounds=new ResizeObserver(schedule);
    bounds.observe(canvas);
    window.addEventListener("scroll",schedule,{passive:true});
    schedule();
    return ()=>{bounds.disconnect();cancelAnimationFrame(frame);window.removeEventListener("scroll",schedule)};
  },[paused]);
  return <section className="statement" ref={scene} aria-label={t("Payment design")}>
    <div className="pin">
      <canvas aria-hidden="true"/>
      <h2>{t("One payment")}<span>{t(".")}</span><br/><em>{t("Four outputs.")}</em></h2>
      <p>{t("One account receives the money. Three receive encrypted zeros. ")}<strong>{t("Compare all four in the ledger.")}</strong></p>
    </div>
  </section>;
}
