/* 關鍵反駁檢驗：上述「全篩 alpha 為負」是否只是因為母體是 S&P 500？
 *
 * S&P 500 成分股整體是上漲的（f60 平均 3.92%），任何「子集」要贏過母體
 * 平均值都很難。更公平的比較是：
 *   ① 用中位數而非平均（避免少數暴漲股拉抬）
 *   ② 看「勝率」：f60 > 0 的比例
 *   ③ 看風險調整：平均 / 左尾
 */
const fs=require("fs");
const cache=JSON.parse(fs.readFileSync("./bt-cache.json","utf8"));
function sma(a,k,i){if(i-k+1<0)return null;let s=0;for(let j=i-k+1;j<=i;j++)s+=a[j];return s/k;}
const ALL=["aboveMa50","aboveMa150","aboveMa200","ma150AboveMa200","ma50AboveLong","ma200Rising"];
const groups={strict:[],loose_ma50long:[],none:[]};
for(const [sym,c] of Object.entries(cache)){
  if(!c||c.length<320)continue;
  const cl=c.map(b=>b.c);
  for(let i=252;i+60<c.length;i++){
    const p=cl[i];
    const m50=sma(cl,50,i),m150=sma(cl,150,i),m200=sma(cl,200,i),m200p=sma(cl,200,i-20);
    if([m50,m150,m200,m200p].some(v=>v==null))continue;
    const f=(cl[i+60]/p-1)*100;
    const st={aboveMa50:p>=m50,aboveMa150:p>=m150,aboveMa200:p>=m200,
      ma150AboveMa200:m150>=m200,ma50AboveLong:m50>=m150&&m50>=m200,ma200Rising:m200>m200p};
    groups.none.push(f);
    if(ALL.every(k=>st[k]))groups.strict.push(f);
    if(st.ma50AboveLong)groups.loose_ma50long.push(f);
  }
}
const mean=a=>a.reduce((x,y)=>x+y,0)/a.length;
const med=a=>{const b=[...a].sort((x,y)=>x-y),m=b.length>>1;return b.length%2?b[m]:(b[m-1]+b[m])/2;};
const q=(a,t)=>{const b=[...a].sort((x,y)=>x-y);return b[Math.floor((b.length-1)*t)];};
const win=a=>a.filter(x=>x>0).length/a.length*100;
const sharpeish=a=>mean(a)/Math.abs(q(a,.1));

console.log("分組                      樣本    平均    中位   勝率    左尾10%  右尾90%  平均/|左尾|");
const row=(n,a)=>console.log(`${n.padEnd(24)}${String(a.length).padStart(7)}${mean(a).toFixed(2).padStart(8)}%${med(a).toFixed(2).padStart(7)}%${win(a).toFixed(1).padStart(7)}%${q(a,.1).toFixed(1).padStart(9)}%${q(a,.9).toFixed(1).padStart(8)}%${sharpeish(a).toFixed(2).padStart(10)}`);
row("六條全過（現行）",groups.strict);
row("僅 ma50AboveLong",groups.loose_ma50long);
row("全部交易日（母體）",groups.none);
console.log("\n若『六條全過』在以上任何一欄明顯勝出，嚴格篩選才有價值。");
