'use strict';
const http=require('http'),crypto=require('crypto');const{WebSocketServer}=require('ws');const{AgentGateway}=require('./agent-gateway');const{A2ARuntime}=require('./a2a-runtime');
// ── Approval queue integration ───────────────────────────────────────────────
let _approvalHandler = null;
function approvalHandler() {
  if (!_approvalHandler) {
    try {
      const aq = require('./approval-queue');
      _approvalHandler = aq.createApprovalHandler();
    } catch (e) {
      _approvalHandler = {
        handle: async (method, pathname) => ({ status: 404, body: { error: 'approval-queue not available: ' + e.message } }),
      };
    }
  }
  return _approvalHandler;
}

class AgentGatewayServer{
 constructor(options={}){this.host=options.host||'127.0.0.1';this.port=options.port??9119;this.token=options.token||process.env.PURPCLAW_GATEWAY_TOKEN||'';if(!['127.0.0.1','localhost','::1'].includes(this.host)&&!this.token)throw new Error('PURPCLAW_GATEWAY_TOKEN is required for non-loopback binds');this.gateway=options.gateway||new AgentGateway(options);this.a2a=new A2ARuntime(this.gateway,options.a2a);this.clients=new Set();this.runs=new Map();this.server=http.createServer((req,res)=>this.http(req,res));this.wss=new WebSocketServer({noServer:true});this.server.on('upgrade',(req,socket,head)=>{if(!this.authorized(req)){socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');return socket.destroy();}this.wss.handleUpgrade(req,socket,head,ws=>this.connect(ws));});for(const event of this.gateway.capabilities().events)this.gateway.on(event,payload=>this.broadcast(event,payload));}
 authorized(req){if(!this.token)return true;const auth=req.headers.authorization||'',url=new URL(req.url,`http://${req.headers.host||'localhost'}`),candidate=auth.startsWith('Bearer ')?auth.slice(7):url.searchParams.get('token')||'';const a=Buffer.from(candidate),b=Buffer.from(this.token);return a.length===b.length&&a.length>0&&crypto.timingSafeEqual(a,b);}
 json(res,status,body){const data=JSON.stringify(body);res.writeHead(status,{'content-type':'application/json','content-length':Buffer.byteLength(data)});res.end(data);}
 async body(req){return new Promise((resolve,reject)=>{let data='';req.on('data',c=>{data+=c;if(data.length>2_000_000){reject(new Error('request too large'));req.destroy();}});req.on('end',()=>{try{resolve(data?JSON.parse(data):{})}catch(e){reject(e)}});req.on('error',reject);});}
 async a2aRequest(req,res,input){if(['SendStreamingMessage','message/stream'].includes(input.method)){res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache','connection':'keep-alive'});return this.a2a.stream(input.id,input.params||{},res);}try{return this.json(res,200,{jsonrpc:'2.0',id:input.id,result:await this.a2a.handle(input.method,input.params||{})});}catch(error){return this.json(res,200,{jsonrpc:'2.0',id:input.id,error:{code:error.code||-32603,message:error.message}});}}
 async http(req,res){try{
  const url=new URL(req.url,`http://${req.headers.host||'localhost'}`);
  if(url.pathname==='/health')return this.json(res,200,{ok:true,protocol:'purpclaw-agent-gateway'});
  if(!this.authorized(req))return this.json(res,401,{error:'unauthorized'});

  // ── Approval REST endpoints ───────────────────────────────────────────────
  const approvalRoutes = [
    { method:'GET',    path:'/approvals',                        route:'list' },
    { method:'GET',    path:'/approvals/allowlist',              route:'allowlist' },
    { method:'POST',   path:'/approvals/allowlist',              route:'allowlist-add' },
    { method:'DELETE', path:'/approvals/allowlist/:pattern',    route:'allowlist-del' },
  ];
  for (const route of approvalRoutes) {
    if (req.method !== route.method) continue;
    let matchPath = route.path;
    const paramNames = [];
    const paramRegex = route.path.replace(/:([^/]+)/g, (_, name) => { paramNames.push(name); return '([^/]+)'; });
    const routeMatch = url.pathname.match(new RegExp('^' + paramRegex + '$'));
    if (!routeMatch) continue;

    const params = {};
    paramNames.forEach((name, i) => { params[name] = routeMatch[i + 1]; });

    if (route.route === 'list') {
      const handler = approvalHandler();
      const result = await handler.handle('GET', '/approvals');
      return this.json(res, result.status, result.body);
    }
    if (route.route === 'allowlist') {
      const handler = approvalHandler();
      const result = await handler.handle('GET', '/approvals/allowlist');
      return this.json(res, result.status, result.body);
    }
    if (route.route === 'allowlist-add') {
      const handler = approvalHandler();
      const body = await this.body(req);
      const result = await handler.handle('POST', '/approvals/allowlist', body);
      return this.json(res, result.status, result.body);
    }
    if (route.route === 'allowlist-del') {
      const handler = approvalHandler();
      const result = await handler.handle('DELETE', `/approvals/allowlist/${params.pattern}`);
      return this.json(res, result.status, result.body);
    }
  }

  // GET /approvals/:id  and  POST /approvals/:id/resolve
  const approvalsIdMatch = url.pathname.match(/^\/approvals\/([^/]+)(\/resolve)?$/);
  if (approvalsIdMatch) {
    const id = approvalsIdMatch[1];
    const isResolve = !!approvalsIdMatch[2];
    if (req.method === 'GET' && !isResolve) {
      const handler = approvalHandler();
      const result = await handler.handle('GET', `/approvals/${id}`);
      return this.json(res, result.status, result.body);
    }
    if (req.method === 'POST' && isResolve) {
      const handler = approvalHandler();
      const body = await this.body(req);
      const result = await handler.handle('POST', `/approvals/${id}/resolve`, body);
      return this.json(res, result.status, result.body);
    }
  }
  // ── End approval endpoints ────────────────────────────────────────────────

  if(req.method==='GET'&&url.pathname==='/.well-known/agent-card.json')return this.json(res,200,this.a2a.card(`http://${req.headers.host||`${this.host}:${this.port}`}`));
  if(req.method==='POST'&&url.pathname==='/a2a')return this.a2aRequest(req,res,await this.body(req));
  if(req.method==='GET'&&url.pathname==='/v1/capabilities')return this.json(res,200,this.gateway.capabilities());
  if(req.method==='GET'&&url.pathname==='/v1/models')return this.json(res,200,{object:'list',data:[{id:'purpclaw-agent',object:'model'}]});
  if(req.method==='POST'&&url.pathname==='/rpc')return this.json(res,200,await this.gateway.handle(await this.body(req)));
  if(req.method==='POST'&&url.pathname==='/v1/chat/completions'){const input=await this.body(req),messages=input.messages||[],prompt=String(messages[messages.length-1]?.content||'');const result=await this.gateway.submit({prompt,projectSeedId:input.projectSeedId||input.project_seed_id,projectRoot:input.projectRoot||input.project_root,turnId:input.turnId||input.turn_id,session_id:req.headers['x-purpclaw-session-id'],max_turns:input.max_turns,platform:'api',operator_initiated:false});return this.json(res,200,{id:result.session_id,object:'chat.completion',model:this.gateway.model,choices:[{index:0,message:{role:'assistant',content:result.message},finish_reason:'stop'}]});}
  if(req.method==='POST'&&url.pathname==='/v1/responses'){const input=await this.body(req),prompt=typeof input.input=='string'?input.input:(input.input||[]).map(x=>x.content||x.text||'').join('\n'),result=await this.gateway.submit({prompt,projectSeedId:input.projectSeedId||input.project_seed_id,projectRoot:input.projectRoot||input.project_root,turnId:input.turnId||input.turn_id,session_id:req.headers['x-purpclaw-session-id'],platform:'api',operator_initiated:false});return this.json(res,200,{id:result.session_id,object:'response',status:'completed',model:this.gateway.model,output:[{type:'message',role:'assistant',content:[{type:'output_text',text:result.message}]}]});}
  if(req.method==='POST'&&url.pathname==='/v1/runs'){const input=await this.body(req),run=await this.gateway.dispatch('invocation.start',{kind:input.kind||'prompt',target:input.target,input:input.prompt||input.input,blocking:false});return this.json(res,202,run);}
  const match=url.pathname.match(/^\/v1\/runs\/([^/]+)(?:\/(events|approval|stop|resume))?$/);if(match){const run=await this.gateway.dispatch('invocation.get',{invocation_id:match[1]});if(!run)return this.json(res,404,{error:'run not found'});if(req.method==='GET'&&!match[2])return this.json(res,200,run);if(req.method==='GET'&&match[2]==='events'){const events=await this.gateway.dispatch('invocation.events',{invocation_id:match[1]});res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});for(const event of events)res.write(`data: ${JSON.stringify(event)}\n\n`);return res.end();}if(req.method==='POST'&&match[2]==='approval'){const input=await this.body(req);return this.json(res,200,await this.gateway.dispatch('approval.respond',{request_id:input.request_id,choice:input.choice}));}if(req.method==='POST'&&match[2]==='stop')return this.json(res,200,await this.gateway.dispatch('invocation.cancel',{invocation_id:match[1]}));if(req.method==='POST'&&match[2]==='resume'){const input=await this.body(req);return this.json(res,200,await this.gateway.dispatch('invocation.resume',{invocation_id:match[1],input:input.input}));}}
  this.json(res,404,{error:'not found'});
 }catch(error){this.json(res,error.code===-32602?400:500,{error:error.message||String(error)});}}
 connect(ws){this.clients.add(ws);ws.on('close',()=>this.clients.delete(ws));ws.on('message',async raw=>{let request;try{request=JSON.parse(raw.toString())}catch{return ws.send(JSON.stringify({jsonrpc:'2.0',id:null,error:{code:-32700,message:'parse error'}}))}ws.send(JSON.stringify(await this.gateway.handle(request)));});ws.send(JSON.stringify({jsonrpc:'2.0',method:'gateway.ready',params:this.gateway.capabilities()}));}
 broadcast(event,payload){const message=JSON.stringify({jsonrpc:'2.0',method:event,params:payload});for(const ws of this.clients)if(ws.readyState===1)ws.send(message);}
 listen(){return new Promise((resolve,reject)=>{this.server.once('error',err=>{if(err.code==='EADDRINUSE'){const original=this.port;console.error(`[gateway-server] port ${original} already in use; trying ephemeral port`);this.server.listen(0,this.host,()=>{const addr=this.server.address();console.error(`[gateway-server] bound to ${addr.address}:${addr.port} (requested ${original})`);resolve(addr);});}else{reject(err);}});this.server.listen(this.port,this.host,()=>resolve(this.server.address()));});}
 close(){return new Promise(resolve=>{for(const ws of this.clients)ws.close();this.wss.close(()=>this.server.close(()=>resolve()));});}
}
module.exports={AgentGatewayServer};
