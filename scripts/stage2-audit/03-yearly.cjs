/* 穩健性檢驗：把 f60 依「進場年份」分組，看 alpha 是否穩定
 * 若某組的正 alpha 只來自單一年份，那它是運氣不是規律。
 */
const fs=require("fs");
const CACHE="./bt-cache.json";
const cache=JSON.parse(fs.readFileSync(CACHE,"utf8"));
const KEYS=["aboveMa50","aboveMa150","aboveMa200","ma150AboveMa200","ma50AboveLong","ma200Rising"];
function sma(a,k,i){if(i-k+1<0)return null;let s=0;for(let j=i-k+1;j<=i;j++)s+=a[j];return s/k;}

const yearly={}; // year -> {random:[],strict:[],cond:{k:[]}}
for(const [sym,c] of Object.entries(cache)){
  if(!c||c.length<320)continue;
  const cl=c.map(b=>b.c);
  for(let i=252;i+60<c.length;i++){
    const p=cl[i];
    const m50=sma(cl,50,i),m150=sma(cl,150,i),m200=sma(cl,200,i),m200p=sma(cl,200,i-20);
    if([m50,m150,m200,m200p].some(v=>v==null))continue;
    const y=new Date(c[i].t).getUTCFullYear();
    if(!yearly[y]){yearly[y]={random:[],strict:[],cond:{}};for(const k of KEYS)yearly[y].cond[k]=[];}
    const f=(cl[i+60]/p-1)*100;
    yearly[y].random.push(f);
    const st={aboveMa50:p>=m50,aboveMa150:p>=m150,aboveMa200:p>=m200,
      ma150AboveMa200:m150>=m200,ma50AboveLong:m50>=m150&&m50>=m200,ma200Rising:m200>m200p};
    const miss=KEYS.filter(k=>!st[k]);
    if(miss.length===0)yearly[y].strict.push(f);
    if(miss.length===1)yearly[y].cond[miss[0]].push(f);
  }
}
const mean=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
const yrs=Object.keys(yearly).sort();
console.log("=== 逐年 alpha（各組平均 f60 − 當年市場平均）===\n");
console.log("年份    市場     嚴格     價>MA50   MA50>長均  MA150>MA200 MA200上升");
for(const y of yrs){
  const d=yearly[y], base=mean(d.random);
  const f=(a)=>{const m=mean(a);return m==null?"   -":((m-base>=0?"+":"")+(m-base).toFixed(2)).padStart(7);};
  console.log(`${y}  ${base.toFixed(2).padStart(6)}% ${f(d.strict)} ${f(d.cond.aboveMa50)} ${f(d.cond.ma50AboveLong)} ${f(d.cond.ma150AboveMa200)} ${f(d.cond.ma200Rising)}`);
}
console.log("\n=== 各組 alpha 的符號一致性（幾個年度為正 / 總年度）===");
const sign=(getter)=>{let pos=0,tot=0;for(const y of yrs){const d=yearly[y],base=mean(d.random),m=mean(getter(d));if(m==null)continue;tot++;if(m-base>0)pos++;}return `${pos}/${tot}`;};
console.log("  嚴格        ",sign(d=>d.strict));
console.log("  價>MA50     ",sign(d=>d.cond.aboveMa50));
console.log("  MA50>長均   ",sign(d=>d.cond.ma50AboveLong));
console.log("  MA150>MA200 ",sign(d=>d.cond.ma150AboveMa200));
console.log("  MA200上升   ",sign(d=>d.cond.ma200Rising));
