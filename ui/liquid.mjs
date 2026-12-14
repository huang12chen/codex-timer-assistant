export function initializeLiquidGlass(selector, {nativeSelector = selector} = {}) {
  const elements = [...document.querySelectorAll(selector)];
  for (const element of elements) element.dataset.liquid = 'native';
  return initializeNativeLight(elements, nativeSelector);
}

// Original native surface lighting: ease only a masked highlight, never text or
// external desktop pixels. One active surface and no idle JavaScript loop.
function initializeNativeLight(elements,selector) {
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  let active=null, frame=0, disposed=false, x=0, y=0, targetX=0, targetY=0, lastTime=0;
  function reset(){cancelAnimationFrame(frame);frame=0;lastTime=0;if(active){active.style.removeProperty('--light-x');active.style.removeProperty('--light-y');active=null;}}
  function syncMotion(){document.documentElement.dataset.fluidMotion=!document.hidden&&!reduced.matches?'running':'paused';if(document.hidden||reduced.matches)reset();}
  function draw(time){
    frame=0;
    if(disposed||!active?.isConnected||document.hidden||reduced.matches){reset();return;}
    const dt=lastTime?Math.min(64,time-lastTime):16;lastTime=time;
    const ease=1-Math.exp(-dt/95);x+=(targetX-x)*ease;y+=(targetY-y)*ease;
    active.style.setProperty('--light-x',`${x.toFixed(1)}px`);active.style.setProperty('--light-y',`${y.toFixed(1)}px`);
    if(Math.abs(targetX-x)+Math.abs(targetY-y)>.15)frame=requestAnimationFrame(draw);else lastTime=0;
  }
  function move(event){
    if(disposed||document.hidden||reduced.matches||event.pointerType==='touch')return;
    const surface=event.target.closest?.(selector);
    if(!surface){reset();return;}
    const rect=surface.getBoundingClientRect();
    if(active!==surface){reset();active=surface;x=rect.width*.32;y=rect.height*.12;}
    targetX=Math.max(0,Math.min(rect.width,event.clientX-rect.left));targetY=Math.max(0,Math.min(rect.height,event.clientY-rect.top));
    if(!frame)frame=requestAnimationFrame(draw);
  }
  syncMotion();
  document.addEventListener('pointermove',move,{passive:true});document.addEventListener('pointerleave',reset);
  document.addEventListener('visibilitychange',syncMotion);reduced.addEventListener('change',syncMotion);window.addEventListener('blur',reset);
  return()=>{disposed=true;reset();document.removeEventListener('pointermove',move);document.removeEventListener('pointerleave',reset);document.removeEventListener('visibilitychange',syncMotion);reduced.removeEventListener('change',syncMotion);window.removeEventListener('blur',reset);delete document.documentElement.dataset.fluidMotion;for(const element of elements)delete element.dataset.liquid;};
}

