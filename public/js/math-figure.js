/* 函数配图：仅接受已知函数的系数，不执行模型返回的表达式。 */
(function(root,factory){
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.MathFigure=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(){
  'use strict';
  const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const num=v=>(typeof v==='number'||typeof v==='string'&&v.trim())&&Number.isFinite(Number(v))?Number(v):NaN;
  const finite=v=>Number.isFinite(num(v))&&Math.abs(num(v))<=1e4;
  const text=v=>typeof v==='string'?v.replace(/[\u0000-\u001f]/g,'').slice(0,80):'';
  function fields(f){
    const plots=[];
    for(const p of (Array.isArray(f.plots)?f.plots:[]).slice(0,6)){
      if(!p||typeof p!=='object')continue;
      const keys=p.type==='linear'?['a','b']:p.type==='quadratic'?['a','b','c']:p.type==='reciprocal'?['k']:null;
      if(!keys||!keys.every(k=>finite(p[k]))||p.type==='quadratic'&&num(p.a)===0||p.type==='reciprocal'&&num(p.k)===0)continue;
      plots.push({type:p.type,...Object.fromEntries(keys.map(k=>[k,num(p[k])])),label:text(p.label),dash:!!p.dash});
    }
    let axes=null;
    if(f.axes&&typeof f.axes==='object'||plots.length){
      const a=f.axes||{},vals=['x_min','x_max','y_min','y_max'].map(k=>num(a[k]));
      axes=vals.every(v=>Number.isFinite(v)&&Math.abs(v)<=1e4)&&vals[1]-vals[0]>=0.01&&vals[3]-vals[2]>=0.01
        ?Object.fromEntries(['x_min','x_max','y_min','y_max'].map((k,i)=>[k,vals[i]]))
        :{x_min:-5,x_max:5,y_min:-5,y_max:5};
    }
    return {axes,plots,note:text(f.note)};
  }
  const value=(p,x)=>p.type==='quadratic'?p.a*x*x+p.b*x+p.c:p.type==='linear'?p.a*x+p.b:p.k/x;
  // 将采样折线裁到坐标窗口，避免渐近线附近产生巨大的 SVG 坐标。
  function clip(a,b,v){
    const dx=b[0]-a[0],dy=b[1]-a[1];let lo=0,hi=1;
    for(const [p,q] of [[-dx,a[0]-v.x_min],[dx,v.x_max-a[0]],[-dy,a[1]-v.y_min],[dy,v.y_max-a[1]]]){
      if(p===0){if(q<0)return null;continue}
      const r=q/p;if(p<0)lo=Math.max(lo,r);else hi=Math.min(hi,r);
      if(lo>hi)return null;
    }
    return [[a[0]+lo*dx,a[1]+lo*dy],[a[0]+hi*dx,a[1]+hi*dy]];
  }
  function paths(p,v){
    const span=v.x_max-v.x_min,epsilon=span/1e6;
    const domains=p.type==='reciprocal'
      ?[[v.x_min,Math.min(v.x_max,-epsilon)],[Math.max(v.x_min,epsilon),v.x_max]]
      :[[v.x_min,v.x_max]];
    const result=[];
    for(const [from,to] of domains){
      if(to<=from)continue;
      const steps=Math.max(24,Math.ceil(400*(to-from)/span));let last=null,current=null;
      for(let i=0;i<=steps;i++){
        const x=from+(to-from)*i/steps,point=[x,value(p,x)];
        if(last){
          const part=clip(last,point,v);
          if(part){
            const end=current&&current[current.length-1];
            if(!end||Math.hypot(end[0]-part[0][0],end[1]-part[0][1])>1e-7){current=[part[0]];result.push(current)}
            current.push(part[1]);
          }else current=null;
        }
        last=point;
      }
    }
    return result;
  }
  function svg(f,caption){
    const v=f.axes;if(!v)return '';
    const colors=['#245e96','#ad382e','#397348','#805596','#735326','#256c75'];
    const W=340,pad=35,plotH=Math.max(250,Math.min(400,70+270*(v.y_max-v.y_min)/(v.x_max-v.x_min)));
    const legendTop=plotH+30,H=legendTop+f.plots.length*17+(f.note?42:8);
    const scale=Math.min((W-pad*2)/(v.x_max-v.x_min),(plotH-pad*2)/(v.y_max-v.y_min));
    const left=(W-(v.x_max-v.x_min)*scale)/2,top=(plotH-(v.y_max-v.y_min)*scale)/2;
    const X=x=>left+(x-v.x_min)*scale,Y=y=>plotH-top-(y-v.y_min)*scale;
    const fmt=n=>Number(n.toFixed(2)),out=[`<rect width="${W}" height="${H}" fill="#fff"/>`],axisLabels=[];
    const line=(a,b,color='#263340',dash=false,width=1.3)=>`<line x1="${fmt(X(a[0]))}" y1="${fmt(Y(a[1]))}" x2="${fmt(X(b[0]))}" y2="${fmt(Y(b[1]))}" style="stroke:${color};stroke-width:${width};fill:none${dash?';stroke-dasharray:4 3':''}"/>`;
    const label=(x,y,t,size=12,anchor='middle',color='#263340')=>`<text x="${fmt(x)}" y="${fmt(y)}" style="font:${size}px Georgia,serif;fill:${color};text-anchor:${anchor};paint-order:stroke;stroke:#fff;stroke-width:3;stroke-linejoin:round">${esc(t)}</text>`;
    const axisLabel=(x,y,t,size=12,anchor='middle')=>{axisLabels.push([x-(anchor==='end'?String(t).length*size*.25:0),y-4,String(t).length*size*.3+3]);return label(x,y,t,size,anchor)};
    const axisX=v.y_min<=0&&v.y_max>=0,axisY=v.x_min<=0&&v.x_max>=0;
    if(axisX){out.push(line([v.x_min,0],[v.x_max,0],'#73808b'));out.push(axisLabel(X(v.x_max)+12,Y(0)+4,'x'))}
    if(axisY){out.push(line([0,v.y_min],[0,v.y_max],'#73808b'));out.push(axisLabel(X(0),Y(v.y_max)-12,'y'))}
    if(axisX&&axisY)out.push(axisLabel(X(0)-9,Y(0)+13,'O',11));
    const tickStep=span=>{const raw=span/5,base=10**Math.floor(Math.log10(raw));return [1,2,5,10].find(x=>x*base>=raw)*base};
    if(axisX){const step=tickStep(v.x_max-v.x_min);for(let x=Math.ceil(v.x_min/step)*step;x<=v.x_max;x+=step){if(Math.abs(x)<step/100)continue;out.push(line([x,0],[x,3/scale],'#73808b',false,0.8),axisLabel(X(x),Y(0)+14,String(fmt(x)),10))}}
    if(axisY){const step=tickStep(v.y_max-v.y_min);for(let y=Math.ceil(v.y_min/step)*step;y<=v.y_max;y+=step){if(Math.abs(y)<step/100)continue;out.push(line([0,y],[3/scale,y],'#73808b',false,0.8),axisLabel(X(0)-6,Y(y)+3,String(fmt(y)),10,'end'))}}
    f.plots.forEach((p,i)=>{
      for(const path of paths(p,v))out.push(`<path d="${path.map((q,j)=>(j?'L':'M')+fmt(X(q[0]))+','+fmt(Y(q[1]))).join(' ')}" style="fill:none;stroke:${colors[i]};stroke-width:1.7${p.dash?';stroke-dasharray:4 3':''}"/>`);
      const legend=p.label||(p.type==='reciprocal'?`y=${p.k}/x`:p.type==='linear'?`y=${p.a}x+(${p.b})`:`y=${p.a}x²+(${p.b})x+(${p.c})`);
      out.push(`<line x1="25" y1="${legendTop+i*17-4}" x2="43" y2="${legendTop+i*17-4}" style="stroke:${colors[i]};stroke-width:2"/>`,label(49,legendTop+i*17,legend,12,'start'));
    });
    const P=f.points,inside=q=>q[0]>=v.x_min&&q[0]<=v.x_max&&q[1]>=v.y_min&&q[1]<=v.y_max;
    f.polygons.forEach(p=>{if(p.points.every(k=>inside(P[k])))out.push(`<polygon points="${p.points.map(k=>fmt(X(P[k][0]))+','+fmt(Y(P[k][1]))).join(' ')}" style="fill:${p.shade?'#eddad7':'none'};stroke:#263340;stroke-width:1.2"/>`)});
    f.circles.forEach(c=>{const q=P[c.center];if(q[0]-c.r>=v.x_min&&q[0]+c.r<=v.x_max&&q[1]-c.r>=v.y_min&&q[1]+c.r<=v.y_max)out.push(`<circle cx="${fmt(X(q[0]))}" cy="${fmt(Y(q[1]))}" r="${fmt(c.r*scale)}" style="fill:none;stroke:#263340;stroke-width:1.2"/>`)});
    f.segments.forEach(([a,b,d])=>{const s=clip(P[a],P[b],v);if(s)out.push(line(s[0],s[1],'#263340',!!d))});
    f.right_angles.forEach(([a,o,b])=>{if(![a,o,b].every(k=>inside(P[k])))return;const origin=[X(P[o][0]),Y(P[o][1])],dir=k=>{const dx=X(P[k][0])-origin[0],dy=Y(P[k][1])-origin[1],len=Math.hypot(dx,dy)||1;return [dx/len*7,dy/len*7]},u=dir(a),w=dir(b);out.push(`<polyline points="${[[u[0],u[1]],[u[0]+w[0],u[1]+w[1]],[w[0],w[1]]].map(q=>fmt(origin[0]+q[0])+','+fmt(origin[1]+q[1])).join(' ')}" style="fill:none;stroke:#263340;stroke-width:1"/>`)});
    const placed=[...axisLabels],points=Object.entries(P).filter(([,q])=>inside(q));
    for(const [name,q] of points){
      const x=X(q[0]),y=Y(q[1]);out.push(`<circle cx="${fmt(x)}" cy="${fmt(y)}" r="2.4" style="fill:#263340"/>`);
      if(name.startsWith('_'))continue;
      let best=[x+12,y-10],bestScore=-Infinity;
      for(const r of [14,23,31])for(let i=0;i<12;i++){
        const a=i*Math.PI/6,lx=x+Math.cos(a)*r,ly=y+Math.sin(a)*r,hw=name.length*3.6+3;
        let score=-(r-14)*0.03;
        if(lx-hw<3||lx+hw>W-3||ly<12||ly>plotH+8)score-=10;
        for(const [,other] of points)if(Math.abs(X(other[0])-lx)<hw+4&&Math.abs(Y(other[1])-ly)<11)score-=4;
        for(const [px,py,pw] of placed)if(Math.abs(px-lx)<hw+pw&&Math.abs(py-ly)<14)score-=5;
        if(axisX&&Math.abs(ly-Y(0))<9||axisY&&Math.abs(lx-X(0))<hw)score-=1;
        if(score>bestScore){bestScore=score;best=[lx,ly]}
      }
      placed.push([...best,name.length*3.6+3]);out.push(label(best[0],best[1]+4,name,13));
    }
    if(f.note){const note=f.note.slice(0,44);for(let i=0;i<note.length;i+=22)out.push(label(W/2,legendTop+f.plots.length*17+12+i/22*14,note.slice(i,i+22),11))}
    return `<svg xmlns="http://www.w3.org/2000/svg" class="figsvg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(caption||'函数与几何配图')}" style="background:#fff"><title>${esc(caption||'AI 题目配图，请核对题设')}</title>${out.join('')}</svg>`;
  }
  return {fields,paths,value,svg};
});
