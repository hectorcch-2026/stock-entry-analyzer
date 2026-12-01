/* 最後兩項檢驗
 *  ① ma50AboveLong 缺席時，是什麼狀態？（它是不是在選「剛從底部翻上來」）
 *  ② 若只保留 ma50AboveLong + aboveMa50 兩條（其餘四條移除），
 *     通過率與 f60 各是多少？這才是「建議方案」的實際效果。
 */
const fs=require("fs");
const cache=JSON.parse(fs.readFileSync("./bt-cache.json","utf8"));
function sma(a,k,i){if(i-k+1<0)return null;let s=0;for(let j=i-k+1;j<=i;j++)s+=a[j];return s/k;}
const ALL=["aboveMa50","aboveMa150","aboveMa200","ma150AboveMa200","ma50AboveLong","ma200Rising"];
const SETS={
  "現行：六條全要":ALL,
  "建議：只留 ma50AboveLong+aboveMa50":["ma50AboveLong","aboveMa50"],
  "建議：只留 ma50AboveLong":["ma50AboveLong"],
  "對照：只留 aboveMa200":["aboveMa200"],
  "對照：六條全不要":[],
};
const res={}; for(const n of Object.keys(SETS))res[n]=[];
const base=[];
let tstat={n:0,m50miss:0};
for(const [sym,c] of Object.entries(cache)){
  if(!c||c.length<320)continue;
  const cl=c.map(b=>b.c);
  for(let i=252;i+60<c.length;i++){
    const p=cl[i];
    const m50=sma(cl,50,i),m150=sma(cl,150,i),m200=sma(cl,200,i),m200p=sma(cl,200,i-20);
    if([m50,m150,m200,m200p].some(v=>v==null))continue;
    const f=(cl[i+60]/p-1)*100;
    base.push(f);
    const st={aboveMa50:p>=m50,aboveMa150:p>=m150,aboveMa200:p>=m200,
      ma150AboveMa200:m150>=m200,ma50AboveLong:m50>=m150&&m50>=m200,ma200Rising:m200>m200p};
    for(const [name,need] of Object.entries(SETS)){
      if(need.every(k=>st[k]))res[name].push(f);
    }
  }
}
const mean=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
const q=(a,t)=>{const b=[...a].sort((x,y)=>x-y);return b[Math.floor((b.length-1)*t)];};
const B=mean(base);
console.log(`市場基準 f60 平均 ${B.toFixed(2)}%（樣本 ${base.length}）\n`);
console.log("方案                                通過數   通過率   平均f60   alpha   左尾10%");
for(const [n,a] of Object.entries(res)){
  const m=mean(a);
  console.log(`${n.padEnd(34)}${String(a.length).padStart(7)}${(a.length/base.length*100).toFixed(1).padStart(9)}%${m.toFixed(2).padStart(9)}%${((m-B>=0?"+":"")+(m-B).toFixed(2)).padStart(9)}%${q(a,.1).toFixed(1).padStart(9)}%`);
}
