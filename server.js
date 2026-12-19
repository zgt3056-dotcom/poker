'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomInt, randomBytes } = require('node:crypto');
const ADMIN = process.env.ADMIN_PASSWORD || '262626';
const rooms = new Map(), limits = new Map();
const secret = () => randomBytes(24).toString('hex');
const labels = ['翻牌前','翻牌','转牌','河牌'];
const kinds = ['高牌','一对','两对','三条','顺子','同花','葫芦','四条','同花顺','皇家同花顺'];
// Keep exact shares when multiple players tie on the same board.
const UNIT = 5040;
const points = n => n / UNIT;
function check(ok, msg='无效操作', status=400) {
  if (!ok) throw Object.assign(new Error(msg), {status});
}
function shuffled() {
  const d = Array.from({length:52}, (_,i)=>i);
  for (let i=51;i>0;i--) {
    const j=randomInt(i+1);
    [d[i], d[j]]=[d[j],d[i]];
  }
  return d;
}
const rank = c => c%13+2;
const suit = c => Math.floor(c/13);
function compare(a,b) {
  for(let i=0;i<a.length;i++) if(a[i]!==b[i]) return a[i]-b[i];
  return 0;
}
function evaluate(cards) {
  const counts = new Map();
  for(const c of cards) counts.set(rank(c),(counts.get(rank(c))||0)+1);
  const ranks=[...counts.keys()].sort((a,b)=>counts.get(b)-counts.get(a)||b-a);
  const first=counts.get(ranks[0]), second=counts.get(ranks[1]);
  const flush=cards.length===5 && cards.every(c=>suit(c)===suit(cards[0]));
  let high=0;
  if(ranks.length===5) {
    if(ranks[0]-ranks[4]===4) high=ranks[0];
    else if(ranks[0]===14 && ranks[1]===5) high=5;
  }
  if(flush&&high) return [high===14?9:8,high];
  if(first===4) return [7,...ranks];
  if(first===3&&second===2) return [6,...ranks];
  if(flush) return [5,...ranks];
  if(high) return [4,high];
  return [first===3?3:first===2?(second===2?2:1):0,...ranks];
}
function best(cards) {
  if(cards.length<=5) return evaluate(cards);
  let result=[-1];
  for(let i=0;i<cards.length;i++) {
    const next=best(cards.filter((_,j)=>i!==j));
    if(compare(next,result)>0) result=next;
  }
  return result;
}
function winners(players, board) {
  let top=[-1], list=[];
  for(const p of players) {
    const value=best([...p.cards,...board]), diff=compare(value,top);
    if(diff>0) { list=[]; top=value; }
    if(diff>=0) list.push(p);
  }
  return {list,kind:kinds[top[0]]};
}
function newRoom(id) {
  return {id,players:[],archive:[],serial:0,button:-1,hand:0,stage:'idle',street:0,
    board:[],runs:[],logs:[],history:[],ver:0,epoch:0,deadline:0,turn:null,seen:Date.now(),waiters:new Set()};
}
const live = r => r.players.filter(p=>!p.removed);
const dealt = r => r.players.filter(p=>p.cards.length);
const active = r => dealt(r).filter(p=>!p.fold);
const pot = r => dealt(r).reduce((s,p)=>s+p.paid,0);
const cap = r => 24-6*r.street;
const busy = r => !['idle','done'].includes(r.stage);
const eligible = r => live(r).filter(p=>p.online&&!p.away);
function log(r,msg) {
  r.logs.unshift(msg);
  if(r.logs.length>80) r.logs.pop();
}
function add(r,name,pin) {
  check(live(r).length<8,'房间已满，最多 8 人');
  check(typeof name==='string' && name.trim() && [...name.trim()].length<=10 && !/[\p{Cc}\p{Cf}]/u.test(name),'请填写 1–10 个字符的昵称');
  check(!live(r).some(p=>p.name===name.trim()),'昵称已使用，请换一个昵称');
  const p={id:++r.serial,name:name.trim(),pin,token:secret(),online:true,last:Date.now(),away:false,
    cards:[],fold:false,bet:0,paid:0,score:0,delta:0,move:'',vote:0};
  r.players.push(p);
  log(r,p.name+' 加入牌桌');
  return p;
}
function nextAfter(players,id) {
  return players.find(p=>p.id>id)||players[0];
}
function start(r) {
  check(!busy(r),'本局仍在进行');
  const seated=eligible(r);
  check(seated.length>=2,'至少需要 2 位在线且未暂离的玩家');
  const dealer=nextAfter(seated,r.button);
  Object.assign(r,{button:dealer.id,hand:r.hand+1,deck:shuffled(),stage:'play',street:0,board:[],
    runs:[],total:0,logs:[],max:0,deadline:0,bonus:[],event:null,decision:'',epoch:r.epoch+1});
  for(const p of r.players) Object.assign(p,{cards:[],fold:false,bet:0,paid:seated.includes(p)?1:0,move:'',pending:seated.includes(p),vote:0,delta:0});
  const cut=seated.indexOf(dealer)+1, order=seated.slice(cut).concat(seated.slice(0,cut));
  for(let i=0;i<2;i++) for(const p of order) p.cards.push(r.deck.pop());
  r.turn=seated.length===2?dealer.id:order[0].id;
  log(r,'第 '+r.hand+' 局 · '+seated.length+' 人各付前注 1');
}
function dealStreet(deck,board) {
  deck.pop(); // burn
  board.push(...deck.splice(board.length? -1 : -3));
}
function result(r,board) {
  const {list,kind}=winners(active(r),board);
  return {board,ids:list.map(p=>p.id),names:list.map(p=>p.name),kind};
}
function is27(cards) {
  return cards.length===2 && suit(cards[0])!==suit(cards[1]) && cards.map(rank).sort().join('')==='27';
}
// Give each extra point to a different board, starting with the first.
function boardShare(pool,count,index) {
  return Math.floor(pool/count)+(index<pool%count?1:0);
}
function settle(r) {
  if(r.stage==='done') return;
  const players=dealt(r), earned=new Set(), pool=pot(r);
  for(const p of players) p.delta=-p.paid*UNIT;
  for(const [index,row] of r.runs.entries()) {
    row.share=boardShare(pool,r.runs.length,index);
    const amount=row.share*UNIT/row.ids.length;
    for(const p of players) if(row.ids.includes(p.id)) {
      p.delta+=amount;
      if(is27(p.cards)) earned.add(p);
    }
  }
  r.bonus=[...earned].map(p=>p.name);
  for(const p of earned) for(const q of players) if(p!==q) {
    q.delta-=2*UNIT; p.delta+=2*UNIT;
  }
  for(const p of players) p.score+=p.delta;
  r.stage='done'; r.deadline=0; r.turn=null; r.epoch++;
  log(r,'本局结算 · 底池 '+pot(r)+(earned.size?' · 杂色 27 奖励 '+r.bonus.join('、'):''));
  r.history.unshift({hand:r.hand,pot:pot(r),runs:r.runs,bonus:r.bonus,rows:players.map(p=>({name:p.name,delta:points(p.delta)})),logs:[...r.logs]});
  r.history.length=Math.min(20,r.history.length);
  archiveRemoved(r);
}
function archiveRemoved(r) {
  for(const p of r.players.filter(p=>p.removed)) r.archive.push({id:p.id,name:p.name,score:points(p.score)});
  r.players=live(r);
}
function advance(r,after) {
  const left=active(r);
  if(left.length===1) {
    r.runs=[{board:r.board,ids:[left[0].id],names:[left[0].name],kind:'其余弃牌'}];
    settle(r);return;
  }
  const pending=left.filter(p=>p.pending);
  if(pending.length) {r.turn=nextAfter(pending,after).id;return;}
  if(r.street<3 && r.max===cap(r)) {
    r.stage='vote';r.turn=null;r.deadline=Date.now()+45000;
    log(r,'下满成局 · 请投票选择跑码次数');
    decide(r);return;
  }
  if(r.street===3) {
    r.runs=[result(r,r.board)];settle(r);return;
  }
  r.street++;r.max=0;
  for(const p of dealt(r)) {
    p.bet=0;
    if(!p.fold) {p.pending=true;p.move='';}
  }
  dealStreet(r.deck,r.board);
  r.turn=nextAfter(left,r.button).id;
  log(r,labels[r.street]+'圈');
}
function act(r,p,move,n) {
  check(r.stage==='play' && p.id===r.turn && !p.fold,'还没轮到你');
  let cost=0;
  if(move==='fold') {p.fold=true;p.move='弃牌';}
  else if(move==='check') {check(p.bet===r.max,'需要跟注或弃牌');p.move='过牌';}
  else if(move==='call') {cost=r.max-p.bet;check(cost>0,'无需跟注');p.move='跟注 '+cost;}
  else {
    if(move==='all') {check(r.street<3,'河牌不能下满');n=cap(r);}
    else check(move==='raise' && Number.isInteger(n) && n>=1 && n<=6,'普通下注只能选择 1–6');
    check(n>r.max,'加注目标须高于本轮最高下注额');
    cost=n-p.bet;p.move=move==='all'?'下满 '+n:(r.max?'加注至 ':'下注 ')+n;
    r.max=n;
    for(const q of active(r)) q.pending=true;
  }
  p.bet+=cost;p.paid+=cost;p.pending=false;
  r.event={seq:++r.epoch,id:p.id,cost,msg:p.move,at:Date.now()};
  log(r,p.name+' · '+p.move);
  advance(r,p.id);
}
function decide(r) {
  const left=active(r);
  if(!left.every(p=>p.vote)) return;
  const counts=[1,2,3].map(n=>left.filter(p=>p.vote===n).length);
  const tied=left.filter(p=>counts[p.vote-1]===Math.max(...counts));
  const {list}=winners(tied,r.board);
  const chosen=nextAfter(list,r.button);
  r.total=chosen.vote;r.stage='run';r.epoch++;
  r.decision=new Set(tied.map(p=>p.vote)).size>1?'平票 · 按 '+chosen.name+' 的选择':'投票结果';
  log(r,r.decision+' · 跑 '+r.total+' 次');
  reveal(r);
}
function reveal(r) {
  const board=[...r.board];
  while(board.length<5) dealStreet(r.deck,board);
  const row=result(r,board);
  row.share=boardShare(pot(r),r.total,r.runs.length);
  r.runs.push(row);
  log(r,'第 '+r.runs.length+' 次 · '+row.names.join('、')+' · '+row.kind+' · '+row.share+' 分');
  r.deadline=Date.now()+(r.runs.length===r.total?1100:2100);
}
function kick(r,p) {
  check(p && p.id!==1,'无法移除此玩家');
  p.removed=true;p.token=null;p.pin=null;p.online=false;
  log(r,p.name+' 被移出房间');
  if(!busy(r)) {
    // Keep the finished hand visible, but free the seat immediately.
    if(p.paid) r.pastPot=(r.pastPot||0)+p.paid;
    archiveRemoved(r);
  } else if(r.stage==='play'&&p.cards.length&&!p.fold && !(r.street<3 && p.bet===cap(r))) {
    p.fold=true;p.pending=false;p.move='弃牌';
    if(r.turn===p.id||active(r).length===1) {r.epoch++;advance(r,p.id);}
  }
  if(r.stage==='vote'&&!p.vote) {p.vote=1;decide(r);}
}

// Only send a player's own cards, or hands exposed during a showdown.
function view(r,me) {
  const show=r.stage==='run'||(r.stage==='done'&&r.runs[0]?.kind!=='其余弃牌');
  return {room:r.id,ver:r.ver,epoch:r.epoch,you:me.id,host:1,button:r.button,hand:r.hand,
    stage:r.stage,street:r.street,label:labels[r.street],turn:r.turn,board:r.board,
    pot:r.stage==='done'?r.history[0].pot:pot(r),max:r.max||0,min:1,cap:cap(r),
    logs:r.logs.slice(0,8),event:r.event,history:r.history,archive:r.archive,
    remaining:Math.max(0,r.deadline-Date.now()),total:r.total,decision:r.decision,runs:r.runs,
    bonus:r.bonus,ready:eligible(r).length,
    strength:me.cards.length&&!me.fold?kinds[best([...me.cards,...r.board])[0]]:'',
    players:live(r).map(p=>({id:p.id,name:p.name,online:p.online,away:p.away,score:points(p.score),
      bet:p.bet,paid:p.paid,fold:p.fold,delta:points(p.delta),move:p.move,playing:!!p.cards.length,
      cards:p===me||(show&&!p.fold)?p.cards:[],vote:p===me||show?p.vote:(p.vote?-1:0)}))};
}
function reply(res,data,status=200) {
  if(res.destroyed||res.writableEnded) return;
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(data));
}
function update(r) {
  r.ver++;
  for(const w of r.waiters) w.finish();
}
function closeRoom(r) {
  rooms.delete(r.id);
  for(const w of r.waiters) w.finish();
}
function poll(r,p,token,res) {
  const waiter={finish(){
    clearTimeout(timer); r.waiters.delete(waiter);
    if(!rooms.has(r.id)) reply(res,{error:'房间已解散或已过期'},410);
    else if(p.token!==token) reply(res,{error:p.removed?'你已被移出房间':'座位已在另一设备登录'},401);
    else reply(res,view(r,p));
  }};
  const timer=setTimeout(waiter.finish,14000);
  r.waiters.add(waiter);
  res.once('close',()=>{clearTimeout(timer);r.waiters.delete(waiter);});
}
function tick(r,now) {
  if(now-r.seen>86400000) return closeRoom(r);
  let changed=false;
  for(const p of live(r)) if(p.online && now-p.last>40000) {
    p.online=false;changed=true;
  }
  if(r.stage==='play') {
    const p=r.players.find(p=>p.id===r.turn);
    if(!p.online && now-p.last>75000) {
      act(r,p,p.bet===r.max?'check':'fold');
      changed=true;
    }
  } else if(r.deadline && now>=r.deadline) {
    if(r.stage==='vote') {
      for(const p of active(r)) p.vote||=1;
      decide(r);
    } else if(r.stage==='run') {
      if(r.runs.length===r.total) settle(r);else reveal(r);
    }
    changed=true;
  }
  if(changed) update(r);
}
function guard(key,max) {
  let x=limits.get(key);
  if(!x||x.until<Date.now()) {x={n:0,until:Date.now()+60000};limits.set(key,x);}
  check(++x.n<=max,'尝试次数过多，请稍后再试',429);
}
function enter(b,ip,res) {
  check(typeof b.pin==='string'&&/^\d{4}$/.test(b.pin),'识别码须为 4 位数字');
  let r,p;
  if(b.action==='create') {
    if(b.password!==ADMIN) {guard('admin'+ip,8);check(false,'管理员密码不正确');}
    check(rooms.size<2000,'房间数量已达上限');
    let id;
    do{id=String(randomInt(100000,1000000));}while(rooms.has(id));
    r=newRoom(id);p=add(r,b.name,b.pin);rooms.set(id,r);
  } else {
    guard('enter'+ip,60);
    r=rooms.get(b.room);check(r,'房间不存在，请确认房号');
    p=live(r).find(p=>p.pin===b.pin);
    if(b.action==='recover') {
      if(!p) {guard('pin'+ip+r.id,8);check(false,'未找到该座位，请检查识别码');}
      p.token=secret();p.online=true;p.last=Date.now();
    } else {
      guard('join'+ip+r.id,24);
      check(!p,'此识别码已被占用。若是本人，请点「找回座位」');
      p=add(r,b.name,b.pin);
    }
  }
  r.seen=Date.now();update(r);
  reply(res,{...view(r,p),token:p.token});
}
function api(b,ip,res) {
  if(['join','create','recover'].includes(b.action)) return enter(b,ip,res);
  const r=rooms.get(b.room);
  check(r,'房间已解散或已过期',410);
  const p=live(r).find(p=>p.token===b.token);
  check(p,'座位已失效，请重新入座或找回座位',401);
  r.seen=p.last=Date.now();
  if(!p.online){p.online=true;update(r);}
  if(b.action==='sync') {
    if(b.ver===r.ver && r.waiters.size<32) return poll(r,p,b.token,res);
    return reply(res,view(r,p));
  }
  if(['start','kick','close'].includes(b.action)) check(p.id===1,'仅房主可操作');
  switch(b.action) {
    case 'close':
      check(!busy(r),'请等待本局结束');
      closeRoom(r);return reply(res,{closed:true});
    case 'kick':kick(r,live(r).find(q=>q.id===b.id));break;
    case 'away':
      p.away=!!b.value;log(r,p.name+(p.away?' 暂离':' 回到牌桌'));break;
    case 'start':
      check(b.epoch===r.epoch,'状态已更新');start(r);break;
    case 'vote':
      check(r.stage==='vote'&&active(r).includes(p)&&!p.vote&&[1,2,3].includes(b.n)&&b.epoch===r.epoch,'当前无法投票');
      p.vote=b.n;decide(r);break;
    case 'move':
      check(b.epoch===r.epoch,'已更新牌局，请重新操作');
      act(r,p,b.move,b.n);break;
    default:check(false);
  }
  update(r);reply(res,view(r,p));
}
const files={'/':['index.html','text/html'],'/index.html':['index.html','text/html'],
  '/app.js':['app.js','text/javascript'],'/style.css':['style.css','text/css'],
  '/night.svg':['night.svg','image/svg+xml'],'/aces.svg':['aces.svg','image/svg+xml'],'/mark.svg':['mark.svg','image/svg+xml']};
const server=http.createServer(async(req,res)=>{
  try {
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const url=new URL(req.url,'http://local').pathname;
    if(req.method==='GET'||req.method==='HEAD') {
      if(url==='/health') return reply(res,{ok:true});
      check(Object.hasOwn(files,url),'页面不存在',404);
      const [file,mime]=files[url];
      const data=fs.readFileSync(path.join(__dirname,'public',file));
      res.writeHead(200,{'Content-Type':mime+'; charset=utf-8','Cache-Control':'no-cache'});res.end(data);return;
    }
    check(url==='/api'&&req.method==='POST'&&req.headers['content-type']?.split(';')[0]==='application/json','无效请求');
    let buf='';
    req.setEncoding('utf8');
    for await(const chunk of req) {buf+=chunk;check(buf.length<=4096,'请求过长',413);}
    let body;
    try {body=JSON.parse(buf);}catch{check(false);}
    check(body&&typeof body==='object');
    const ip=req.headers['x-forwarded-for']?.split(',').at(-1).trim()||req.socket.remoteAddress;
    api(body,ip,res);
  } catch(e) {
    if(!e.status) console.error(e);
    reply(res,{error:e.status?e.message:'服务异常，请重试'},e.status||500);
  }
});
if(require.main===module && process.argv[2]!=='--test') {
  setInterval(()=>{const now=Date.now();for(const r of rooms.values())tick(r,now);},25).unref();
  setInterval(()=>{for(const [k,v] of limits) if(v.until<Date.now()) limits.delete(k);},60000).unref();
  server.listen(Number(process.env.PORT||3000),'0.0.0.0',()=>console.log('天神のPoker · http://localhost:'+server.address().port));
}
module.exports={server,rooms,act,start,add,view,newRoom,decide,settle,kick,tick,best};
