// Reference decision function. Inputs are normalized on the server.
export const factors=['multiComponent','dependency','uncertainty','verification','transition'];
export function decide(x) {
 if(!factors.every(k=>typeof x[k]==='boolean')||
 !['critical','high','normal'].includes(x.risk)||
 !['simple','medium','high','critical'].includes(x.floor)||
 !['numeric','none'].includes(x.comparison)||
 !Number.isSafeInteger(x.chars)||x.chars<0||
 !Number.isSafeInteger(x.sections)||x.sections<0||
 !['askVisual','askHtml'].every(k=>typeof x[k]==='boolean')) throw new Error('incomplete inputs');
 const scores=['simple','medium','high','critical'];
 const score=factors.filter(k=>x[k]).length;
 const rank=Math.max(scores.indexOf(x.floor),x.risk==='critical'?3:x.risk==='high'||score>=3?2:score>=1?1:0);
 const visual=rank>=2||x.askVisual;
 return {level:scores[rank],score,visual,chart:visual&&x.comparison==='numeric',html:x.askHtml||x.chars>=3500||x.sections>=5};
}
