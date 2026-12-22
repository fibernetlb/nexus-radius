// Costs are stored in ten-thousandths of a USD per Mbps.
export function priceRate(plan,cost){
  if(plan?.currency!=='USD'||!Number.isSafeInteger(plan.price_cents)||plan.price_cents<=0||
     !Number.isSafeInteger(cost)||cost<=0)return null;
  const rate=Number(BigInt(plan.price_cents)*100000n/BigInt(cost));
  return Math.min(1000000,Math.max(64,rate));
}
