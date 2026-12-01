const vals=['p','m50','m150','m200'];
function perms(a){ if(a.length<=1)return [a.slice()]; const out=[];
  for(let i=0;i<a.length;i++){ const rest=a.slice(0,i).concat(a.slice(i+1));
    for(const q of perms(rest)) out.push([a[i]].concat(q)); } return out; }

const NAMES=['aboveMa50','aboveMa150','aboveMa200','ma150AboveMa200','ma50AboveLong'];

function bitsOf(order){
  const rank={}; order.forEach((k,i)=>{ rank[k]=vals.length-i; });
  const ge=(a,b)=>rank[a]>=rank[b];
  return [ge('p','m50'), ge('p','m150'), ge('p','m200'), ge('m150','m200'), ge('m50','m150')&&ge('m50','m200')];
}

const seen=new Map();
const all=perms(vals);
for(const o of all){
  const b=bitsOf(o);
  const key=b.map(x=>x?'1':'0').join('');
  if(!seen.has(key)) seen.set(key,[]);
  seen.get(key).push(o.join('>'));
}

const keys=[...seen.keys()].sort();
console.log(`輸入：24 種排列（4!）→ 只產生 ${keys.length} 種不同的 5-bit 組合（理論上限 32）`);
console.log('位序：aboveMa50, aboveMa150, aboveMa200, ma150AboveMa200, ma50AboveLong\n');
for(const k of keys){
  const miss=NAMES.filter((_,i)=>k[i]==='0');
  console.log(`  ${k}  ${miss.length?'缺 '+miss.join(', '):'全過'}`);
  console.log(`          例：${seen.get(k)[0]}`);
}
console.log('\n=== 從未單獨缺席的條件 ===');
for(let i=0;i<5;i++){
  const soleOnly=keys.filter(k=>k[i]==='0'&&k.split('').filter(c=>c==='0').length===1);
  console.log(`  ${NAMES[i].padEnd(18)} 可單獨缺席的組合數 = ${soleOnly.length}${soleOnly.length===0?'   ← 不可能單獨缺席':''}`);
}
console.log('\n=== 每個條件缺席時，必然同時缺席的條件 ===');
for(let i=0;i<5;i++){
  const rows=keys.filter(k=>k[i]==='0');
  if(!rows.length){console.log(`  ${NAMES[i]}: 從不缺席`);continue;}
  const always=NAMES.filter((_,j)=>j!==i&&rows.every(k=>k[j]==='0'));
  console.log(`  ${NAMES[i].padEnd(18)} 缺席組合 ${rows.length} 個；必然連帶缺席：${always.length?always.join(', '):'無'}`);
}
