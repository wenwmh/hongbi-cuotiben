import {useState,useRef,StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import './src/styles/globals.css';
import {ContentSoftSwap,CollapseMotion} from '@/components/ui/motion';
import {Button,ModalDialog,Select,Input,Card} from '@/components/ui/primitives';
import {Skeleton} from '@/components/ui/controls';
import {ConfirmDialog} from '@/components/ui/alert-dialog';
import {Sheet,SheetContent} from '@/components/ui/sheet';
import {DropdownMenu,DropdownMenuContent,DropdownMenuTrigger,DropdownMenuItem} from '@/components/ui/dropdown-menu';
function Lab(){
 const [tab,T]=useState('试卷'), [open,O]=useState(false),[busy,B]=useState(0),[panel,P]=useState(''),[error,E]=useState(''),[msg,M]=useState('就绪'),[value,V]=useState('单选题');
 const trigger=useRef<HTMLButtonElement>(null);
 const request=(n)=>{ B(n);M('正在保存');setTimeout(()=>{B(0);M('已保存')},n) };
 const confirm=()=>{B(800);setTimeout(()=>{B(0);if(error){P('');E('');M('已归档')}else E('离线示例：未能归档，请重试')},800)};
 return <main className="mx-auto max-w-3xl p-4 sm:p-12 space-y-4">
 <header className="flex items-center justify-between py-3 border-b"><h1 className="font-display text-xl font-semibold">唯智学鉴工坊</h1><span className="text-xs text-[var(--ink-muted)]">本地交互样例</span></header>
 <Card className="space-y-4 p-4"><div className="flex flex-wrap gap-2">{['试卷','题库','收藏'].map(t=><Button key={t} onClick={()=>T(t)} variant={tab===t?'brand':'secondary'}>{t}</Button>)}</div>
 <ContentSoftSwap swapKey={tab} className="swapped"><h2 className="font-semibold text-base mb-2">{tab} · 示例内容</h2><Button onClick={()=>M('查看'+tab)}>查看{tab}</Button></ContentSoftSwap>
 <Button ref={trigger} onClick={()=>O(!open)} aria-expanded={open}>详细说明</Button><CollapseMotion open={open} triggerRef={trigger}><div className="bg-[var(--bg-subtle)] p-3 space-y-2"><p>此处仅展示本地示例，不发起请求。</p><Button onClick={()=>O(false)}>收起说明</Button></div></CollapseMotion></Card>
 <Card className="p-4 space-y-3"><h2 className="font-semibold">编辑与筛选</h2><div className="flex flex-wrap gap-2">
 {['编辑','抽屉','归档'].map(p=><Button key={p} onClick={()=>P(p)}>{p}</Button>)}
 <DropdownMenu><DropdownMenuTrigger asChild><Button>更多</Button></DropdownMenuTrigger><DropdownMenuContent><DropdownMenuItem onSelect={()=>M('已收藏')}>添加收藏</DropdownMenuItem></DropdownMenuContent></DropdownMenu>
 <Select className="w-32" aria-label="题型" value={value} onValueChange={V} options={['单选题','简答题'].map(value=>({label:value,value}))} /></div></Card>
 <Card className="p-4 space-y-3"><h2 className="font-semibold">请求反馈</h2><div className="flex items-center gap-2 flex-wrap"><Button id="short" onClick={()=>request(65)} loading={busy===65}>快速保存</Button><Button id="long" variant="brand" onClick={()=>request(850)} loading={busy===850}>常规保存</Button><span role="status" className="text-xs">{msg}</span></div><div className="h-4" id="sk">{[65,850].includes(busy)&&<Skeleton delayMs={160} className="w-44 h-4"/>}</div></Card>
 <ModalDialog open={panel==='编辑'} title="编辑示例" onClose={()=>P('')}><Input autoFocus defaultValue="示例标题" /></ModalDialog>
 <Sheet open={panel==='抽屉'} onOpenChange={()=>P('')}><SheetContent title="本地预览"><p className="p-4">仅用于检查交互响应</p></SheetContent></Sheet>
 <ConfirmDialog open={panel==='归档'} title="归档示例" description="这是一个模拟操作，首次提交会失败。" loading={busy===800} error={error} onConfirm={confirm} onOpenChange={()=>P('')}/>
 </main>
}
createRoot(document.getElementById('root')).render(<StrictMode><Lab/></StrictMode>);
