'use strict';
const $=id=>document.getElementById(id);
const paths={
  user:'M19 21v-2a7 5 0 0 0-14 0v2 M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  lock:'M5 10h14v11H5z M8 10V7a4 4 0 1 1 8 0v3 M12 15v2',
  hash:'M5 8h15M4 16h15M10 3 7 21M17 3l-3 18',
  key:'M14 12a5 5 0 1 0-2-2L3 19v2h4v-3h3l4-6',
  plus:'M12 5v14M5 12h14',
  enter:'M14 4h6v16h-6M3 12h12m-5-5 5 5-5 5',
  exit:'M10 4H4v16h6M8 12h13m-5-5 5 5-5 5',
  book:'M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5Q16 3 12 6V20',
  bill:'M5 3h14v18l-3-2-4 2-4-2-3 2z M9 8h6M9 13h6',
  history:'M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v6l4 2',
  copy:'M9 9h12v12H9z M5 15H3V3h12v2',
  arrow:'M3 12h17m-7-7 7 7-7 7'
};
const icon=k=>`<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[k]}"/></svg>`;
for(const i of document.querySelectorAll('[data-icon]')) i.innerHTML=icon(i.dataset.icon);
const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const fmt=n=>(n>0?'+':'')+Number(n.toFixed(3));
const score=n=>`<b class="${n>0?'up':n<0?'down':''}">${fmt(n)}</b>`;
const button=(action,text,cls='',value='',disabled=false)=>`<button data-do="${action}" class="${cls}" data-val="${value}" ${disabled?'disabled':''}>${text}</button>`;
let mode='join',s=null,session=null,generation=0,controller,posting=false,dialog='',half=false,toastTimer,voteUntil=0;
const me=()=>s.players.find(p=>p.id===s.you);
const host=()=>s.you===s.host;
const busy=()=>['play','vote','run'].includes(s.stage);
const queryRoom=new URLSearchParams(location.search).get('room')||'';
function remember(key,value) {
  try{
    if(value===undefined) return localStorage.getItem(key);
    if(value===null) localStorage.removeItem(key);else localStorage.setItem(key,value);
  }catch{}
}
function toast(msg) {
  clearTimeout(toastTimer);$('toast').textContent=msg;$('toast').hidden=false;
  toastTimer=setTimeout(()=>$('toast').hidden=true,3200);
}
function entry(modeName) {
  mode=modeName;
  const create=mode==='create',recover=mode==='recover';
  for(const [id,row,hide] of [['nick','nameRow',recover],['room','roomRow',create],['pass','passRow',!create]]) {
    $(row).hidden=$(id).disabled=hide;
  }
  document.querySelectorAll('.tabs button').forEach(b=>b.classList.toggle('selected',b.dataset.do===(create?'create':'join')));
  $('pinHint').textContent=recover?'填写原来的识别码':'自己设置，用于找回座位';
  $('recover').hidden=create;
  $('recover').innerHTML=recover?'新玩家？<b>加入房间</b>':'已有座位？<b>找回座位</b>';
  $('submit').innerHTML=(create?'创建并入座':recover?'找回座位':'进入牌桌')+icon('arrow');
}
for(const id of ['pin','room']) $(id).oninput=()=>$(id).value=$(id).value.replace(/\D/g,'');
async function request(data,signal) {
  const r=await fetch('/api',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),signal});
  const value=await r.json();
  if(!r.ok) throw Object.assign(new Error(value.error),{status:r.status});
  return value;
}
$('entry').onsubmit=async e=>{
  e.preventDefault();
  if($('submit').disabled)return;
  $('submit').disabled=true;
  try {
    const data=await request({action:mode,name:$('nick').value.trim(),pin:$('pin').value,room:$('room').value,password:mode==='create'?$('pass').value:undefined},AbortSignal.timeout(12000));
    $('pin').value=$('pass').value='';
    session={room:data.room,token:data.token};
    remember('tenjin:'+data.room,data.token);remember('tenjin:name',data.players.find(p=>p.id===data.you).name);
    display(data);reconnect();
  }catch(e){toast(e.status?e.message:'连接失败，请检查网络或尝试找回座位');}
  finally{$('submit').disabled=false;}
};
function signal(ok) {
  $('signal').textContent=ok?'已连接':'重连中';
  $('signal').className=ok?'':'offline';
}
function display(data) {
  signal(true);
  if(s&&data.ver<=s.ver)return;
  const prev=s;s=data;
  if(!prev) {
    document.body.classList.add('atTable');
    $('lobby').hidden=true;$('game').hidden=$('roomHead').hidden=false;
    $('invite').innerHTML='房间 '+s.room+icon('copy');
    history.replaceState(null,'','/?room='+s.room);
  }
  voteUntil=Date.now()+s.remaining;
  render(prev);
  if(dialog==='bill')bill();
  if(dialog==='history')historyView();
}
function lobby(msg,clear=false) {
  generation++;controller?.abort();
  if(session) {
    $('room').value=session.room;
    if(clear&&remember('tenjin:'+session.room)===session.token)remember('tenjin:'+session.room,null);
  }
  session=null;s=null;posting=false;hide();
  document.body.classList.remove('atTable');
  $('lobby').hidden=false;$('game').hidden=$('roomHead').hidden=true;
  history.replaceState(null,'','/');
  entry('join');if(msg)toast(msg);
}
function reconnect() {
  if(!session)return;
  controller?.abort();
  const g=++generation;
  (async()=>{
    let delay=400,force=true;
    while(g===generation&&session) {
      const c=controller=new AbortController(),timer=setTimeout(()=>c.abort(),force?7000:21500);
      try {
        const value=await request({...session,action:'sync',ver:force?-1:s?.ver},c.signal);
        if(g!==generation)return;
        display(value);force=false;delay=400;
      } catch(e) {
        if(g!==generation)return;
        if(e.status===401||e.status===410)return lobby(e.message,true);
        signal(false);force=true;
        await new Promise(resolve=>setTimeout(resolve,delay));delay=Math.min(4000,delay*1.6);
      }finally{clearTimeout(timer);}
    }
  })();
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden)reconnect();});
for(const event of ['online','pageshow','focus']) window.addEventListener(event,reconnect);
window.addEventListener('offline',()=>signal(false));
async function send(action,fields={}) {
  if(posting||!session)return;
  posting=true;
  const current=session;
  try {
    const data=await request({...session,action,epoch:s.epoch,...fields},AbortSignal.timeout(8500));
    if(session!==current)return;
    if(data.closed)lobby('房间已解散',true);else display(data);
  }catch(e){
    if(session!==current)return;
    if([401,410].includes(e.status))return lobby(e.message,true);
    toast(e.status?e.message:'网络不稳定，正在核对牌局');reconnect();
  }finally{if(session===current)posting=false;}
}
function card(c,flip=false) {
  if(c===undefined)return '<div class="card empty"></div>';
  if(c===-1)return '<div class="card back"></div>';
  const suit=Math.floor(c/13),r='23456789TJQKA'[c%13],v=r==='T'?'10':r;
  return `<div class="card ${suit===1||suit===2?'red':''} ${flip?'flip':''}"><b>${v}</b><span>${'♠♥♦♣'[suit]}</span></div>`;
}
const cards=(arr,flip=10,n=arr.length)=>`<div class="cards">${Array.from({length:n},(_,i)=>card(arr[i],i>=flip)).join('')}</div>`;
const positions=[[0],[0,4],[0,3,5],[0,2,4,6],[0,2,3,5,6],[0,1,3,4,5,7],[0,1,2,3,5,6,7],[0,1,2,3,4,5,6,7]];
const actionStyles={'下注':'bet','加注':'raise','弃牌':'fold','过牌':'check','跟注':'call','下满':'all'};
const selfHint='电脑右键或手机长按自己的昵称，可暂离或返回';
function actionStyle(label) {
  const key=actionStyles[label.slice(0,2)];
  return key?'badge move-'+key:'';
}
function seat(p,pos,prev) {
  const mine=p.id===s.you,turn=s.turn===p.id;
  const label=!p.online?'离线':!p.playing?(p.away?'暂离':busy()?'等下局':'已入座'):
    p.fold?'弃牌':s.stage==='done'?fmt(p.delta):s.stage==='vote'?(p.vote?'已投票':'投票中'):
    turn?'思考中':p.move||'';
  const hand=p.playing&&!p.fold?(p.cards.length?p.cards:[-1,-1]):[];
  const win=s.stage==='done'&&s.runs.some(row=>row.ids.includes(p.id));
  return `<article class="seat pos${pos} ${mine?'mine':''} ${turn?'active':''} ${p.fold?'folded':''} ${win?'winning':''}">
    <div class="hole">${cards(hand,prev?.hand!==s.hand?0:10)}</div>
    <button class="identity" data-player="${p.id}" title="${esc(p.name)}${mine?' · '+selfHint:''}" ${mine?'aria-haspopup="dialog"':''}>
    <span class="avatar" style="--h:${[0,262,173,345,210,32,287,150,12][p.id%8]}">${esc([...p.name][0])}</span>
    <span class="who"><strong>${p.id===1?'♛ ':''}${esc(p.name)}</strong>${score(p.score)}</span>
    ${s.button===p.id?'<i class="dealer">D</i>':''}</button>
    <div class="tag"><span class="${actionStyle(label)}">${label}</span></div>
    ${p.away&&p.playing?'<span class="awayFlag">暂离</span>':''}
    ${s.stage==='play'&&p.bet&&!p.fold?`<span class="stake">◉ ${p.bet}</span>`:''}
  </article>`;
}
function runRows(prev) {
  return s.runs.map((row,i)=>`<div class="runrow">${cards(row.board,prev&&prev.hand===s.hand&&prev.runs.length<=i?s.board.length:10)}
    <div><strong>${esc(row.names.join('、'))}</strong><small>${row.kind} · ${row.share}分</small></div></div>`).join('');
}
function render(prev) {
  const self=me(),stage=s.stage,idle=stage==='idle',done=stage==='done',myTurn=s.turn===s.you;
  const index=s.players.indexOf(self),order=s.players.slice(index).concat(s.players.slice(0,index));
  const kind=({idle:'等待开局',done:'本局结束',vote:'跑码投票',run:'跑码中'})[stage]||s.label;
  $('round').textContent=(s.hand?'第 '+s.hand+' 局  ·  ':'')+kind+'　'+s.players.length+'/8 人';
  $('seats').innerHTML=order.map((p,i)=>seat(p,positions[order.length-1][i],prev)).join('');
  const old=prev?.hand===s.hand?prev.board.length:0;
  const multi=(stage==='run'||done)&&s.total;
  $('center').classList.toggle('multi',!!multi);
  $('center').innerHTML=idle?`<img src="/mark.svg" class="watermark"><h2>天神のPoker</h2><p>${s.ready<2?'等待好友入座':'已有 '+s.ready+' 人就绪'}</p>${button('invite','复制邀请链接','inviteBtn')}`:
    `<div class="pot"><i></i>底池 <b>${s.pot}</b>${multi?' · '+s.runs.length+'/'+s.total:''}</div>
    ${multi?runRows(prev):cards(s.board,old,5)}
    <div class="summary">${multi?(done?'跑码结束':esc(s.decision)):done?esc(s.runs[0].names.join('、'))+' · '+s.runs[0].kind:stage==='vote'?'下满成局':self.playing&&!self.fold?'我的牌型 · '+s.strength:'本局观战'}</div>`;
  if(s.event&&prev&&prev.event?.seq!==s.event.seq&&Date.now()-s.event.at<12000) {
    const el=document.querySelector('[data-player="'+s.event.id+'"]');
    if(el){
      const a=el.getBoundingClientRect(),b=$('arena').getBoundingClientRect();
      const fx=document.createElement('div');fx.className='fx '+actionStyle(s.event.msg);
      fx.style.left=a.left+a.width/2-b.left+'px';fx.style.top=a.top-b.top+'px';
      fx.innerHTML=(s.event.cost?'<i></i>':'')+esc(s.event.msg);
      $('effects').append(fx);
      fx.animate([{opacity:1,offset:0},{opacity:1,offset:.55},
        {left:s.event.cost?'50%':fx.style.left,top:s.event.cost?'47%':fx.style.top,opacity:0,transform:'translate(-50%,-140%)'}
      ],{duration:s.event.cost?850:1300}).onfinish=()=>fx.remove();
    }
  }
  let line='',actions='';
  if(idle||done) {
    line=done?(s.bonus?.length?'杂色 27 奖励 · '+esc(s.bonus.join('、'))+'　':'')+'本局 '+score(self.delta):selfHint;
    if(self.away)actions+=button('away','回到牌桌','',0);
    if(host())actions+=button('start',s.ready<2?'等待其他玩家':idle?'开始游戏':'下一局','primary','',s.ready<2);
    else if(!self.away)actions+='<span>等待房主开局</span>';
    if(done)actions+=button('history','本局明细');
  }else if(stage==='vote'){
    line='跑几次？剩余 <b id="seconds"></b> 秒';
    actions=self.playing&&!self.fold&&!self.vote?[1,2,3].map(n=>button('vote','跑 '+n+' 次','',n)).join(''):`<span>${self.vote?'已选 '+self.vote+' 次 · ':''}等待投票结束</span>`;
  }else if(stage==='run'){
    line=esc(s.decision)+' · 跑 '+s.total+' 次';actions='<span>正在逐轮开牌</span>';
  }else{
    const due=s.max-self.bet;
    line=myTurn?(due?'需跟注 '+due:'可过牌')+' · 本轮已投 '+self.bet+(s.max<6?(s.max?'　加注至':'　下注'):''):
      '等待 '+esc(s.players.find(p=>p.id===s.turn)?.name||'')+' 行动';
    if(self.playing&&!self.fold) {
      actions=`<div class="numbers">${[1,2,3,4,5,6].map(n=>button('raise',n,s.max?'move-raise':'move-bet',n,!myTurn||n<=s.max)).join('')}</div>
        <div class="moves">${button('fold','弃牌','danger','',!myTurn)}${button(due?'call':'check',due?'跟注 '+due:'过牌','primary','',!myTurn)}
        ${s.street<3?button('all','下满 '+s.cap,'purple','',!myTurn||s.max===s.cap):''}</div>`;
    }else actions=button('history','牌局记录')+button('away',self.away?'回到牌桌':'下局暂离','',self.away?0:1);
  }
  $('dock').innerHTML=`<div class="prompt ${myTurn?'turn':''}">${myTurn?'轮到你 · ':''}${line}</div><div class="actions">${actions}</div>`;
  countdown();
}
function countdown() {if($('seconds'))$('seconds').textContent=Math.max(0,Math.ceil((voteUntil-Date.now())/1000));}
setInterval(countdown,250);

function show(key,title,html) {
  dialog=key;$('modalTitle').textContent=title;$('content').innerHTML=html;
  if(!$('modal').open)$('modal').showModal();
}
function hide() {dialog='';$('modal').close();}
$('modal').addEventListener('cancel',()=>{dialog='';});
$('modal').onclick=e=>{if(e.target===$('modal')&&e.clientX<$('modal').getBoundingClientRect().left)hide();};
function rules() {
  show('rules','牌桌规则',`
  <h3>01　开局与行动</h3>
  <p>2–8 人，初始账单为 0。每局每人前注 1，无盲注。庄位顺移，庄家左侧先行动，单挑翻牌前由庄家先行动。每局结束统一记账，可为负数。</p>
  <h3>02　下注与下满</h3>
  <p>数字表示本轮累计下注额。普通下注每轮最多 6，四轮最多 24，另计前注。加注只需高于本轮最高下注额，例如对手下 2，你可加注至 3、4、5 或 6。翻牌前、翻牌、转牌可分别下满至 24、18、12，河牌无下满。此前轮次没投满的额度不顺延。</p>
  <h3>03　跑码与奖励</h3>
  <p>下满被跟注后，仍在局中的玩家投票跑 1–3 次，45 秒未投按 1 次。票数相同按平票选项支持者当前牌力裁决，同牌力从庄家左侧起优先。</p>
  <p>多轮跑码按整数分池。余 1 分给第一轮，余 2 分给前两轮各 1 分。例如 50 分跑三次，依次分配 17、17、16 分。同轮平手的赢家均分该轮积分。</p>
  <p>杂色 2、7 赢得底池份额（含平手或其他人全弃），同局每位其他发牌玩家各付 2 分，多次跑赢只奖励一次。</p>
  <h3>04　牌型由大到小</h3>
  <p>皇家同花顺 › 同花顺 › 四条 › 葫芦 › 同花 › 顺子 › 三条 › 两对 › 一对 › 高牌。七选五，花色不分大小。</p>
  <h3>05　暂离与重连</h3>
  <p>${selfHint}。已发牌的本局照常进行。连续失联 75 秒后轮到你时自动过牌或弃牌。可凭原房号和识别码找回座位，请勿分享识别码。房主可长按或右键其他玩家昵称移出。</p>`);
}
function bill() {
  const rows=[...s.players,...s.archive].sort((a,b)=>b.score-a.score);
  show('bill','总账单',`<p>房间 ${s.room} · ${busy()?'当前局尚未计入':'已结算 '+s.hand+' 局'}</p>
    <div class="ledger">${rows.map(p=>`<div><span>${esc(p.name)}${p.id===s.you?'（我）':p.online===undefined?'（已移出）':''}</span>${score(p.score/(half?2:1))}</div>`).join('')}</div>
    <p>${half?'已按原账单 ÷ 2 显示':'原始积分'} · 展示最多 3 位小数</p>
    <div class="actions">${button('half',half?'恢复原账单':'账单 ÷ 2')+button('cancel','返回牌桌','primary')}</div>
    ${host()?button('dissolve',busy()?'本局结束后可解散':'解散房间','danger wide','',busy()):''}`);
}
function historyView() {
  show('history','牌局记录',`<p>${s.stage==='done'?'最近 20 局':'当前动态'}</p>
    ${s.stage!=='done'?s.logs.map(m=>`<div class="log">${esc(m)}</div>`).join(''):''}
    ${s.history.map((h,i)=>`<details ${i===0?'open':''}><summary>第 ${h.hand} 局　底池 ${h.pot}</summary>
    ${h.runs.map((r,i)=>`<div class="rec">${cards(r.board)}<p>${h.runs.length>1?'第 '+(i+1)+' 轮 · '+r.share+' 分 · ':''}${esc(r.names.join('、'))} · ${r.kind}</p></div>`).join('')}
    <div class="ledger">${h.rows.map(row=>`<div>${esc(row.name)}${score(row.delta)}</div>`).join('')}</div>
    ${h.logs.map(m=>`<div class="log">${esc(m)}</div>`).join('')}</details>`).join('')}`);
}
function playerMenu(el) {
  const p=s?.players.find(p=>p.id===Number(el.dataset.player));
  if(!p)return;
  if(p.id===s.you)show('self',p.name+' · 我的座位',`<p>${p.away?'返回后从下一局开始参与。':'暂离期间保留座位和账单，下局起暂停发牌。已发牌的本局仍需正常行动。'}</p>${button('away',p.away?'回到牌桌':'暂离','primary wide',p.away?0:1)}`);
  else if(host())show('kick','移出 '+p.name+'？',`<p>立即释放座位并保留历史账单。正在进行的普通手牌按弃牌处理，已下满的手牌保留结算资格。</p>${button('kick','确认移出','danger wide',p.id)}`);
}
let press,startPoint;
document.addEventListener('pointerdown',e=>{
  if(e.button!==0)return;
  const el=e.target.closest('[data-player]');if(!el)return;
  startPoint=[e.clientX,e.clientY];
  clearTimeout(press);press=setTimeout(()=>playerMenu(el),570);
});
document.addEventListener('pointermove',e=>{if(startPoint&&Math.hypot(e.clientX-startPoint[0],e.clientY-startPoint[1])>12)clearTimeout(press);});
for(const name of ['pointerup','pointercancel'])document.addEventListener(name,()=>clearTimeout(press));
$('seats').addEventListener('contextmenu',e=>{
  const el=e.target.closest('.identity[data-player]');
  if(!el||!s)return;
  e.preventDefault();
  clearTimeout(press);
  startPoint=null;
  if(!dialog)playerMenu(el);
},{capture:true});
document.addEventListener('click',async e=>{
  const b=e.target.closest('button');if(!b||b.disabled)return;
  if(b.hasAttribute('data-player')) {
    if(!e.detail)playerMenu(b);
    else if(!dialog)toast(+b.dataset.player===s.you?selfHint:host()?'长按或右键昵称可移出玩家':b.title);
    return;
  }
  const a=b.dataset.do,n=Number(b.dataset.val);
  switch(a){
    case 'join':case 'create':entry(a);break;
    case 'recover':entry(mode==='recover'?'join':'recover');break;
    case 'rules':rules();break;
    case 'invite':{
      const url=location.origin+'/?room='+s.room;
      try{await navigator.clipboard.writeText(url);toast('已复制邀请链接 · '+s.room);}
      catch{show('link','邀请好友','<p>复制链接发给好友</p><input readonly value="'+esc(url)+'">');$('content').querySelector('input').select();}
      break;
    }
    case 'bill':half=false;bill();break;
    case 'half':half=!half;bill();break;
    case 'history':historyView();break;
    case 'cancel':hide();break;
    case 'leave':show('leave','返回大厅？','<p>座位和账单保留。若本局已发牌，离开后仍会按掉线规则处理。</p>'+button('exit','暂离并返回大厅','wide primary'));break;
    case 'exit':await send('away',{value:true});if(session)lobby('可凭房号和识别码找回座位');break;
    case 'dissolve':show('confirm','确认解散房间？','<p>所有人将断开，账单和识别码将永久删除。请先保存账单截图。</p>'+button('close','确认解散','danger wide'));break;
    case 'kick':hide();send('kick',{id:n});break;
    case 'away':hide();send('away',{value:!!n});break;
    case 'start':case 'close':send(a);break;
    case 'vote':send('vote',{n});break;
    case 'all':show('all','确认下满至 '+s.cap+'？','<p>还需投入 '+(s.cap-me().bet)+'，有人跟注后将投票跑码。</p>'+button('confirmAll','确认下满','primary wide',s.epoch));break;
    case 'confirmAll':hide();if(n===s.epoch)send('move',{move:'all'});break;
    case 'fold':case 'check':case 'call':case 'raise':send('move',{move:a,n});break;
  }
});
$('nick').value=remember('tenjin:name')||'';
$('room').value=/^\d{6}$/.test(queryRoom)?queryRoom:'';
entry('join');
const token=remember('tenjin:'+$('room').value);
if(token) {session={token,room:queryRoom};reconnect();}
