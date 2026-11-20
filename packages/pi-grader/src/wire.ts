type Protocol='openai-completions'|'anthropic-messages';
const token=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;

export function cappedPayload(init:RequestInit|undefined,api:Protocol,limit:number):RequestInit{
  if(typeof init?.body!=='string')throw new Error('Expected SDK JSON model payload');
  const payload=JSON.parse(init.body);
  const cap=api==='anthropic-messages'?['max_tokens']:['max_tokens','max_completion_tokens'];
  if(!cap.some(k=>k in payload))payload[cap.at(-1)!]=limit;
  for(const key of cap)if(key in payload)payload[key]=token(payload[key])&&payload[key]>0?Math.min(payload[key],limit):limit;
  if(api==='anthropic-messages'&&payload.thinking?.type==='enabled'){
    const max=payload.max_tokens-1;
    if(max<1024){delete payload.thinking;delete payload.output_config;}
    else payload.thinking.budget_tokens=Math.min(max,payload.thinking.budget_tokens??1024);
  }
  const headers=new Headers(init.headers);headers.delete('content-length');
  return {...init,headers,body:JSON.stringify(payload)};
}

// Inspect SSE on the same backpressured stream that the SDK consumes: no clone/tee
// buffer and no SDK-defaulted token counts or coalesced tool IDs as wire evidence.
export class WireAudit {
  private decoder=new TextDecoder();
  private buffered='';
  private data:string[]=[];
  private eventSize=0;
  private size=0;
  private input?:number;
  private output?:number;
  private declarations=new Set<number>();
  private toolChoice?:number;
  private cacheRead=0;
  private cacheWrite=0;
  private invalidUsage=false;
  private ids=new Map<string,string>();
  private positions=new Set<string>();
  private invalidToolIds=false;
  constructor(private readonly api:Protocol){}
  matchesUsage(sdk:{input:number;output:number}){
    if(this.invalidUsage||this.input===undefined||this.output===undefined)return false;
    const input=this.input+(this.api==='anthropic-messages'?this.cacheRead+this.cacheWrite:0);
    return Number.isSafeInteger(input+this.output)&&input+this.output>0&&input===sdk.input&&this.output===sdk.output;
  }
  get toolIdsValid(){return !this.invalidToolIds&&[...this.positions].every(pos=>this.ids.has(pos));}
  private observeId(pos:string,id:unknown){
    this.positions.add(pos);
    if(id===undefined||id===null)return; // fragments may omit the ID
    if(typeof id!=='string'||!id.trim()||this.ids.has(pos)&&this.ids.get(pos)!==id){this.invalidToolIds=true;return;}
    if([...this.ids].some(([other,value])=>other!==pos&&value===id))this.invalidToolIds=true;
    this.ids.set(pos,id);
  }
  private event(){
    const body=this.data.join('\n');this.data=[];this.eventSize=0;
    if(!body||body==='[DONE]')return;
    let e;try{e=JSON.parse(body);}catch{return;}
    const usage=this.api==='anthropic-messages'?(e.type==='message_start'?e.message?.usage:e.type==='message_delta'?e.usage:null):e.usage??e.choices?.[0]?.usage;
    // Mirror the SDK's precedence, but replace the evidence on each update.
    if(usage!=null){
      const i=usage[this.api==='anthropic-messages'?'input_tokens':'prompt_tokens'];
      const o=usage[this.api==='anthropic-messages'?'output_tokens':'completion_tokens'];
      if(this.api==='openai-completions'){
        // Do not splice together partial usage objects or accept SDK zero defaults.
        this.input=token(i)?i:undefined;this.output=token(o)?o:undefined;
      }else{
        if(i!==undefined){if(token(i))this.input=i;else this.invalidUsage=true;}
        // message_start may contain a placeholder zero; bill the cumulative final count.
        if(e.type==='message_delta'&&o!==undefined){if(token(o))this.output=o;else this.invalidUsage=true;}
      }
      if(this.api==='anthropic-messages'){
        const {cache_creation_input_tokens:write,cache_read_input_tokens:read}=usage;
        if(write!==undefined){if(token(write))this.cacheWrite=write;else this.invalidUsage=true;}
        if(read!==undefined){if(token(read))this.cacheRead=read;else this.invalidUsage=true;}
      }
    }
    if(this.api==='anthropic-messages'){
      if(e.type==='content_block_start'&&['tool_use','server_tool_use'].includes(e.content_block?.type))this.observeId(String(e.index),e.content_block.id);
    }else if(Array.isArray(e.choices)){
      const indices=new Set<number>(),ids=new Set<string>();
      for(const [choice,c] of e.choices.entries())if(Array.isArray(c?.delta?.tool_calls))for(const t of c.delta.tool_calls){
        const choiceId=c.index??0;
        // Pi assembles the first choice only, keyed by tool index and ID.
        if(choice!==0||!token(choiceId)||!token(t?.index)||this.toolChoice!==undefined&&this.toolChoice!==choiceId){this.invalidToolIds=true;continue;}
        this.toolChoice=choiceId;
        const {index}=t,name=t.function?.name;
        if(indices.has(index)||typeof t.id==='string'&&ids.has(t.id))this.invalidToolIds=true;
        indices.add(index);if(typeof t.id==='string')ids.add(t.id);
        if(typeof name==='string'&&name.trim()){
          if(this.declarations.has(index)||typeof t.id!=='string'||!t.id.trim())this.invalidToolIds=true;
          this.declarations.add(index);
        }else if((name!=null&&name!=='')||!this.declarations.has(index)||typeof t.function?.arguments!=='string'){
          this.invalidToolIds=true;
        }
        this.observeId(String(index),t.id);
      }
    }
  }
  private feed(chunk:string,final=false){
    let text=this.buffered+chunk;
    const trailingCr=!final&&text.endsWith('\r');
    if(trailingCr)text=text.slice(0,-1);
    const lines=text.split(/\r\n|\n|\r/);this.buffered=lines.pop()!+(trailingCr?'\r':'');
    for(const line of lines){if(!line)this.event();else if(line.startsWith('data:')){
      this.eventSize+=line.length;if(this.eventSize>4*1024*1024)throw new Error('Oversized provider event');
      this.data.push(line.slice(5).trimStart());
    }}
    if(this.buffered.length>4*1024*1024)throw new Error('Oversized provider line');
  }
  response(response:Response){
    if(!response.ok||!response.body)return response;
    const watched=response.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
      transform:(chunk,controller)=>{
        this.size+=chunk.byteLength;if(this.size>8*1024*1024)throw new Error('Oversized provider stream');
        this.feed(this.decoder.decode(chunk,{stream:true}));controller.enqueue(chunk);
      },
      flush:()=>this.feed(this.decoder.decode()+'\n\n',true),
    }));
    return new Response(watched,{status:response.status,statusText:response.statusText,headers:response.headers});
  }
}
