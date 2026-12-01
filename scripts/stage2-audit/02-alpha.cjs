/* 擴充回測：加做兩件事
 *  ① 對照「隨機抽樣」基準（整體市場 f60 分佈），把 beta 從 alpha 裡剝離
 *  ② 逐條計算「放寬這一條」vs「維持嚴格」的 f60 差異（paired 比較）
 */
const ds=require("../../lib/datasource");
const fs=require("fs");
const CACHE="./bt-cache.json";
let cache=fs.existsSync(CACHE)?JSON.parse(fs.readFileSync(CACHE,"utf8")):{};

function sma(a,k,i){if(i-k+1<0)return null;let s=0;for(let j=i-k+1;j<=i;j++)s+=a[j];return s/k;}
const KEYS=["aboveMa50","aboveMa150","aboveMa200","ma150AboveMa200","ma50AboveLong","ma200Rising"];

function evalAt(c,i){
  if(i<252)return null;
  const cl=c.map(b=>b.c); const p=cl[i];
  const m50=sma(cl,50,i),m150=sma(cl,150,i),m200=sma(cl,200,i),m200p=sma(cl,200,i-20);
  if([m50,m150,m200,m200p].some(v=>v==null))return null;
  if(i+60>=c.length)return null;
  return {
    fwd:(cl[i+60]/p-1)*100,
    c:{aboveMa50:p>=m50,aboveMa150:p>=m150,aboveMa200:p>=m200,
       ma150AboveMa200:m150>=m200,ma50AboveLong:m50>=m150&&m50>=m200,
       ma200Rising:m200>m200p},
  };
}

(async()=>{
  const pool=require("../../lib/pool-us-500.json").symbols;
  const N=Number(process.argv[2]||200);
  const syms=pool.slice(0,N).map(x=>x.symbol);
  const data={strict:[],random:[]};
  for(const k of KEYS)data[k]=[];
  let done=0;
  for(const s of syms){
    let c=cache[s];
    if(!c){ try{c=(await ds.chart(s,"5y","1d")).candles||[];}catch(e){c=[];} cache[s]=c; }
    if(c.length<320){done++;continue;}
    for(let i=252;i+60<c.length;i++){
      const v=evalAt(c,i); if(!v)continue;
      data.random.push(v.fwd);           // 全部交易日 = 市場基準
      const miss=KEYS.filter(k=>!v.c[k]);
      if(miss.length===0)data.strict.push(v.fwd);
      // 該條缺席、其餘全過的樣本 → 用來算「放寬這條的代價」
      if(miss.length===1)data[miss[0]].push(v.fwd);
    }
    done++; if(done%40===0){process.stdout.write(`\r  ${done}/${syms.length}`);fs.writeFileSync(CACHE,JSON.stringify(cache));}
  }
  process.stdout.write(`\r  ${done}/${syms.length}\n`);
  fs.writeFileSync(CACHE,JSON.stringify(cache));

  const mean=a=>a.reduce((x,y)=>x+y,0)/a.length;
  const med=a=>{const b=[...a].sort((x,y)=>x-y),m=b.length>>1;return b.length%2?b[m]:(b[m-1]+b[m])/2;};
  const q=(a,t)=>{const b=[...a].sort((x,y)=>x-y);return b[Math.floor((b.length-1)*t)];};

  const base=mean(data.random);
  console.log(`\n=== 基準（全部交易日 ${data.random.length} 個樣本）===`);
  console.log(`  平均 f60 ${base.toFixed(2)}%  中位 ${med(data.random).toFixed(2)}%  左尾10% ${q(data.random,.1).toFixed(1)}%`);
  console.log(`\n=== 各組 f60（已扣除市場基準 = alpha）===`);
  console.log(`分組                樣本     平均     alpha      中位    左尾10%  <-20%`);
  const row=(name,a)=>{
    if(a.length<50){console.log(`${name.padEnd(18)}${String(a.length).padStart(7)}  樣本不足`);return;}
    const m=mean(a);
    console.log(`${name.padEnd(18)}${String(a.length).padStart(7)}${m.toFixed(2).padStart(8)}%${(m-base>=0?"+":"")}${(m-base).toFixed(2).padStart(8)}%${med(a).toFixed(2).padStart(8)}%${q(a,.1).toFixed(1).padStart(8)}%${(a.filter(x=>x<-20).length/a.length*100).toFixed(1).padStart(7)}%`);
  };
  row("★ 嚴格(六條全過)",data.strict);
  for(const k of KEYS)row(`放寬 ${k.replace("aboveMa","價>MA").replace("ma150AboveMa200","MA150>MA200").replace("ma50AboveLong","MA50>長均").replace("ma200Rising","MA200上升")}`,data[k]);
})();
