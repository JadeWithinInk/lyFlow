// 结果查看（HTTP 宿主）：原生 Pose3D 场景、STL 采样与四个科学图像端口、点云组身份与选择、SceneSpec 缩放与导出、
// 二维旋转框与掩膜叠图、法线着色、图像元信息与像素延迟到达时的运行归属、跨坐标系叠图需要显式外参，
// 以及同次运行完成后刷新延迟的绑定。复用 e2e:http 的外部 React 宿主、桩服务器与浏览器，由 http.mjs 汇总。
// 合成夹具（fixture）会替换页面上的传输方法，所以排在要用真实后端的分组之后。

import fs from 'node:fs';
import path from 'node:path';

import { sleep } from './cdp.mjs';
import { ROOT } from './harness.mjs';
import { buildGraph, clickSelector, newDoc, runAndWait, select } from './page.mjs';

const MODEL_GRAPH = 'p6-model-viewer.lyflow.json';
const MODEL_ASSETS = [MODEL_GRAPH, 'p6-viewer-cuboid.stl', 'p3-marker-scene.png', 'p3-camera.json'];

/** 把模型查看图及它引用的文件拷进桩服务器的工作区，返回那个目录。 */
function stageModelViewer(ws) {
  const dir = path.join(ws, 'result-viewer');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of MODEL_ASSETS)
    fs.copyFileSync(path.join(ROOT, 'examples', name), path.join(dir, name));
  return dir;
}

const downloadsOf = (ws) => path.join(ws, 'downloads');

async function waitForDownload(ws, match) {
  const dir = downloadsOf(ws);
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (fs.existsSync(dir) && fs.readdirSync(dir).some(match)) return true;
    if (Date.now() > deadline) return false;
    await sleep(100);
  }
}

const waitCanvasPort = (cdp, port) =>
  cdp.waitFor(
    `document.querySelector('[data-testid=viewer-image-canvas]')?.dataset.imageEpoch?.includes('|${port}|')`,
    { timeoutMs: 15_000, what: `图像画布画上了 ${port} 端口` },
  );

const change = async (cdp, selector, value) => {
  await cdp.eval(
    `const element = document.querySelector(${JSON.stringify(selector)}); if(!element) throw new Error('missing control'); element.value = ${JSON.stringify(value)}; element.dispatchEvent(new Event('change', { bubbles:true })); return true;`,
  );
};
const fixture = async (cdp, kind) =>
  cdp.eval(`
  const bridge = window.__lyflow, {graph,execution,ui,manifest}=bridge.stores;
  ui.getState().setAutoRun(false);
  const id='18446744073709551614';
  const pose=(dim,extras={})=>({kind:'Record',type:'vision.Pose'+dim+'D.v1',data:{id:'零件甲',frame:'camera',unit:dim===2?'px':'m',position:dim===2?[3,3]:[0,0,2],size:dim===2?[4,2]:[0.2,0.4,0.3],...(dim===2?{angle:Math.PI/4}:{rotation:[0,0,0,1]}),...extras}});
  const rec=(type,data)=>({kind:'Record',type,data});
  const stat=(port,type,value,n=1,sourceCloudId)=>({port,type,value,elementCount:n,byteSize:0,...(sourceCloudId?{sourceCloudId}:{})});
  const group=rec('cloud.Groups.v1',{sourceCloudId:id,pointCount:3,frame:'camera',unit:'m',groups:[{id:'甲',offset:0,count:2},{id:'乙',offset:2,count:1}]});
  const imageValue={kind:'Image',width:8,height:8,channels:1,depth:'u8'};
  const normalValue={kind:'Image',width:8,height:8,channels:3,depth:'f32'};
  let infos={};
  if(${JSON.stringify(kind)}==='groups') infos={parent:[stat('cloud','PointCloud',undefined,3,id)],fixture:[stat('cloud','PointCloud',undefined,1,'7'),stat('groups','Record',group),stat('indices','Indices',undefined,3)]};
  else if(${JSON.stringify(kind)}==='scene') infos={fixture:[stat('scene','Record',rec('visualization.SceneSpec.v1',{schemaVersion:1,frame:{id:'profile',unit:'mm',axes:['u','h'],yDirection:'down'},layers:[{id:'circle',frame:{id:'profile',unit:'mm',axes:['u','h'],yDirection:'down'},kind:'circle',center:[2,3],radius:1,color:'#5ec9d8'},{id:'name',frame:{id:'profile',unit:'mm',axes:['u','h'],yDirection:'down'},kind:'text',position:[2,3],text:'中文<script>',color:'#5ec9d8'}]}))]};
  else infos={fixture:[stat('image','Image',imageValue,64),stat('normal','Image',normalValue,64),stat('poses','Record',pose(2)),stat('maskInfo','Record',rec('vision.Masks2D.v1',{frame:'camera',unit:'px',width:8,height:8,layout:'NHW',items:[{id:'零件甲',index:0,hasMask:true}]})),stat('masks','Tensor',{kind:'Tensor',shape:[1,8,8],count:64},64),stat('quality','Record',rec('image.ModelProjection.v1',{outputs:{normal:{encoding:'camera-unit-vector-xyz'}}}))]};
  if(${JSON.stringify(kind)}==='image3d') infos.fixture=[...infos.fixture.filter(o=>!['poses','maskInfo','masks'].includes(o.port)),stat('poses','Record',pose(3,{frame:'world',position:[0,0,4],size:[2,2,0.4]})),stat('camera','Record',rec('vision.CameraCalib.v1',{frame:'camera',unit:'m',imageSize:[8,8],cameraMatrix:[4,0,3,0,4,3,0,0,1],distortion:[]}))];
  if(${JSON.stringify(kind)}==='cloudimage') infos={parent:[stat('cloud','PointCloud',undefined,3,id)],fixture:[stat('image','Image',imageValue,64),stat('groups','Record',group),stat('indices','Indices',undefined,3),stat('camera','Record',rec('vision.CameraCalib.v1',{frame:'camera',unit:'m',imageSize:[8,8],cameraMatrix:[4,0,3,0,4,3,0,0,1],distortion:[]}))]};
  const cloud=(which,cap)=>{const total=which==='parent'?3:1, stride=cap>0?Math.max(1,Math.ceil(total/cap)):1, count=Math.ceil(total/stride), buf=new ArrayBuffer(40+count*12),v=new DataView(buf); v.setUint32(0,0x4350594c,true);v.setUint32(4,count,true);v.setUint32(8,total,true);new Float32Array(buf,16,6).set([0,0,1,2,0,1]); for(let n=0;n<count;n++)new Float32Array(buf,40+n*12,3).set([n*stride,0,1]);return buf;};
  bridge.transport.getRuntimeCapabilities=async()=>({schemaVersion:1,resultBindings:true,cloudSampling:'ordered-stride-v1'});
  bridge.transport.getRunBindings=async(runId)=>({schemaVersion:1,type:'lyflow.RunBindings.v1',runId,entries:Object.entries(infos).flatMap(([nodeId,outputs])=>outputs.map(o=>({...o,nodeId,recordType:o.value?.type}))),missing:[]});
  bridge.transport.getOutputInfo=async(run,node)=>infos[node]??[];
  bridge.transport.getOutputCloud=async(run,node,port,cap)=>cloud(node,cap);
  bridge.transport.getOutputIndices=async()=>{const b=new ArrayBuffer(36),h=new DataView(b);h.setUint32(0,0x5849594c,true);h.setUint32(4,3,true);h.setUint32(8,3,true);h.setBigUint64(16,BigInt(id),true);new Int32Array(b,24,3).set([0,2,1]);return b;};
  bridge.transport.getOutputTensor=async()=>{const b=new ArrayBuffer(56+64*4),h=new DataView(b);h.setUint32(0,0x4e54594c,true);h.setUint32(4,3,true);h.setUint32(12,64,true);h.setBigUint64(24,64n,true);new BigInt64Array(b,32,3).set([1n,8n,8n]);const p=new Float32Array(b,56,64);for(let y=2;y<6;y++)for(let x=2;x<6;x++)p[y*8+x]=1;return b;};
  bridge.transport.getOutputImage=async(run,node,port)=>{const normal=port==='normal',channels=normal?3:1,bytes=normal?4:1,b=new ArrayBuffer(48+64*channels*bytes),h=new DataView(b);[0x4d49594c,8,8,channels,bytes,0,8,8,0,8,8*channels*bytes,0].forEach((n,i)=>h.setUint32(i*4,n,true));if(normal){const p=new Float32Array(b,48);for(let n=1;n<64;n++)p.set([0,0,-1],n*3);}else new Uint8Array(b,48).fill(80);return b;};
  const op={id:'fixture.op',version:'1.0.0',label:'结果查看夹具',category:'test',inputs:[],outputs:infos.fixture.map(o=>({name:o.port,type:o.type,required:true})),params:[]};
  const m=manifest.getState();manifest.setState({operatorsById:new Map([...m.operatorsById,[op.id,op]]),coreInfo:{...m.coreInfo,generation:(m.coreInfo?.generation??0)+1}});
  graph.getState().loadDoc({schemaVersion:1,id:'fixture',nodes:[{id:'fixture',op:op.id,params:{},ui:{position:{x:0,y:0}}}],edges:[]},null);
  execution.setState({runId:'fixture-'+${JSON.stringify(kind)},resultRunId:'fixture-'+${JSON.stringify(kind)},runStatus:'ok',preview:false,nodes:new Map([['fixture',{state:'done',errors:[],stats:{outputs:infos.fixture}}]])});
  ui.getState().setViewerContentPick(null); ui.getState().setSelection(['fixture'], []);
  return true;
`);

async function suiteNativeResults(cdp, report, ws) {
  report.section('结果查看：原生 Pose3D、STL 采样的四个图像端口、点云组选择、SceneSpec 导出');

  const dir = stageModelViewer(ws);
  fs.mkdirSync(downloadsOf(ws), { recursive: true });
  await cdp.send('Browser.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: downloadsOf(ws),
    eventsEnabled: true,
  });
  await cdp.eval('window.__lyflow.stores.ui.getState().setAutoRun(false);return true;');
  await newDoc(cdp);

  const ids = await buildGraph(
    cdp,
    [
      {
        key: 'a',
        op: 'pose.construct_3d',
        params: { id: '真实工件', frame: 'camera', position: [0, 0, 1], size: [0.1, 0.2, 0.3] },
      },
    ],
    [],
  );
  await runAndWait(cdp, () => cdp.eval('return window.__lyflow.run();'));
  await select(cdp, ids.a);
  await cdp.waitFor("document.querySelector('[data-testid=viewer-pose-controls]') !== null");
  report.eq(
    '原生 Pose3D 节点：3D 视图带叠加',
    await cdp.eval("return document.querySelector('.lyflow-viewer').dataset.overlay;"),
    '1',
  );
  await clickSelector(
    cdp,
    '[data-testid=viewer-pose-controls] input[type=checkbox]:nth-of-type(1)',
  );

  const modelGraphPath = path.join(dir, MODEL_GRAPH);
  const modelGraph = JSON.parse(fs.readFileSync(modelGraphPath, 'utf8'));
  await cdp.eval(
    `window.__lyflow.stores.graph.getState().loadDoc(${JSON.stringify(modelGraph)}, ${JSON.stringify(modelGraphPath)});return true;`,
  );
  await runAndWait(cdp, () => cdp.eval('return window.__lyflow.run();'));
  await select(cdp, 'render');
  await cdp.waitFor("document.querySelector('[aria-label=图像输出端口]')?.options.length===5");
  for (const imagePort of ['mask', 'edge_mask', 'depth', 'normal']) {
    await change(cdp, '[aria-label=图像输出端口]', imagePort);
    await cdp.waitFor(
      "document.querySelector('[data-testid=viewer-image-export]')?.disabled===false",
    );
    await waitCanvasPort(cdp, imagePort);
    report.eq(
      `模型渲染的 ${imagePort} 端口：画布 1280×960`,
      await cdp.eval(
        "const c=document.querySelector('[data-testid=viewer-image-canvas]');return [c.width,c.height];",
      ),
      [1280, 960],
    );
  }
  await clickSelector(cdp, '[data-testid=viewer-image-export]');

  await fixture(cdp, 'groups');
  await cdp.waitFor("document.querySelector('[aria-label=点云分组来源]')?.options.length===2");
  await change(cdp, '[aria-label=点云分组来源]', 'fixture:groups');
  await cdp.waitFor("document.querySelector('[aria-label=点云组身份]')?.options.length===3");
  await change(cdp, '[aria-label=点云组身份]', '乙');
  await cdp.waitFor(
    "document.querySelector('.lyflow-viewer__count')?.textContent.startsWith('1 / 3')",
  );

  await fixture(cdp, 'scene');
  await cdp.waitFor("document.querySelector('[data-testid=result-scene] img')?.naturalWidth>0");
  report.ok(
    'SceneSpec 结果带坐标系 profile',
    await cdp.eval(
      "return document.querySelector('[data-testid=result-scene]').textContent.includes('profile');",
    ),
  );
  await clickSelector(cdp, '[aria-label=放大结构化结果]');
  await clickSelector(cdp, '[data-testid=result-scene] a[download]');
  report.ok(
    'SceneSpec 的 SVG 下载落成文件',
    await waitForDownload(ws, (name) => name.endsWith('.svg')),
  );
}

async function suiteImageEpoch(cdp, report, ws) {
  report.section(
    '结果查看：二维叠图、法线映射，元信息与像素延迟到达时结果、编码与 PNG 同属一次运行',
  );

  await fixture(cdp, 'image');
  await cdp.waitFor("document.querySelector('[aria-label=叠加工件]')?.options.length===2");
  await clickSelector(cdp, '[data-testid=image-result-tools] summary');
  await change(cdp, '[aria-label=叠加工件]', 'fixture:poses');
  await change(cdp, '[aria-label=图像坐标系]', 'camera');
  await cdp.waitFor("document.querySelector('img[alt=工件与点云投影]')?.naturalWidth>0");
  report.eq(
    '二维工件叠到相机坐标系：状态提示为空',
    await cdp.eval(
      "return document.querySelector('[data-testid=image-result-tools] [role=status]').textContent;",
    ),
    '',
  );
  await clickSelector(cdp, '[data-testid=image-result-tools] summary');
  await clickSelector(cdp, '[data-testid=image-result-tools] summary');
  await clickSelector(cdp, '[data-testid=viewer-image-export]');
  await change(cdp, '[aria-label=图像输出端口]', 'normal');
  await cdp.waitFor(
    "document.querySelector('[data-testid=viewer-image-pane]')?.dataset.source==='output' && document.querySelector('[aria-label=图像输出端口]')?.value==='normal'",
  );
  await waitCanvasPort(cdp, 'normal');
  const normal = await cdp.eval(
    "const c=document.querySelector('[data-testid=viewer-image-canvas]');const p=c.getContext('2d').getImageData(0,0,2,1).data; return [...p];",
  );
  report.eq('法线图：背景像素是不透明黑', normal.slice(0, 4), [0, 0, 0, 255]);
  report.eq('法线 [0,0,-1] 映射为 RGB(128,128,0)', normal.slice(4, 8), [128, 128, 0, 255]);

  await change(cdp, '[aria-label=图像输出端口]', 'image');
  await cdp.waitFor(
    "document.querySelector('[data-testid=viewer-image-export]')?.disabled===false && document.querySelector('[data-testid=viewer-image-canvas]')?.dataset.imageEpoch.includes('|image|')",
  );
  const svgA = await cdp.eval(
    "return await (await fetch(document.querySelector('img[alt=工件与点云投影]').src)).text();",
  );
  const pixelsA = await cdp.eval(
    "return [...document.querySelector('[data-testid=viewer-image-canvas]').getContext('2d').getImageData(0,0,1,1).data];",
  );
  await cdp.eval(`
  const t=window.__lyflow.transport, e=window.__lyflow.stores.execution;
  const oldInfo=t.getOutputInfo.bind(t),oldImage=t.getOutputImage.bind(t);
  const next=JSON.parse(JSON.stringify(e.getState().nodes.get('fixture').stats.outputs)).filter(o=>!['maskInfo','masks'].includes(o.port));
  Object.assign(next.find(o=>o.port==='image').value,{channels:3,depth:'f32'});
  Object.assign(next.find(o=>o.port==='poses').value.data,{position:[6,6],angle:0});
  next.find(o=>o.port==='quality').value.data.outputs.image={encoding:'camera-unit-vector-xyz'};
  const meta=new Promise(resolve=>window.__releaseMetadata=resolve),pixels=new Promise(resolve=>window.__releasePixels=resolve);
  t.getOutputInfo=async(run,node)=>{if(run!=='fixture-image-delayed')return oldInfo(run,node);window.__metadataRequested=true;await meta;return next;};
  t.getOutputImage=async(run,...args)=>{if(run!=='fixture-image-delayed')return oldImage(run,...args);window.__pixelsRequested=true;await pixels;const b=new ArrayBuffer(48+64*3*4),h=new DataView(b);[0x4d49594c,8,8,3,4,0,8,8,0,8,96,0].forEach((n,i)=>h.setUint32(i*4,n,true));const values=new Float32Array(b,48);for(let n=1;n<64;n++)values.set([0,0,-1],n*3);return b;};
  e.setState({runId:'fixture-image-delayed',resultRunId:'fixture-image-delayed',runStatus:'ok',nodes:new Map([['fixture',{state:'done',errors:[],stats:{outputs:next}}]])});
  return true;
`);
  await cdp.waitFor('window.__metadataRequested===true');
  report.eq(
    '新运行的元信息还没到：图像面板仍显示旧运行',
    await cdp.eval(
      "return document.querySelector('[data-testid=viewer-image-pane]').dataset.showingRun;",
    ),
    'fixture-image',
  );
  report.ok(
    '新运行的元信息还没到：叠加 SVG 还是旧的',
    (await cdp.eval(
      "return await (await fetch(document.querySelector('img[alt=工件与点云投影]').src)).text();",
    )) === svgA,
  );
  await cdp.eval('window.__releaseMetadata();return true;');
  await cdp.waitFor(
    "window.__pixelsRequested===true && document.querySelector('[data-testid=viewer-image]').dataset.stale==='1'",
  );
  report.eq(
    '像素还没到：PNG 导出置灰',
    await cdp.eval("return document.querySelector('[data-testid=viewer-image-export]').disabled;"),
    true,
  );
  report.eq(
    '像素还没到：叠加图撤下',
    await cdp.eval("return document.querySelector('img[alt=工件与点云投影]')===null;"),
    true,
  );
  report.eq(
    '像素还没到：画布仍是旧像素',
    await cdp.eval(
      "return [...document.querySelector('[data-testid=viewer-image-canvas]').getContext('2d').getImageData(0,0,1,1).data];",
    ),
    pixelsA,
  );
  await cdp.eval('window.__releasePixels();return true;');
  await cdp.waitFor(
    "document.querySelector('[data-testid=viewer-image-export]').disabled===false && document.querySelector('[data-testid=viewer-image-canvas]').dataset.imageEpoch.startsWith('fixture-image-delayed|') && document.querySelector('img[alt=工件与点云投影]')?.naturalWidth>0",
  );
  report.eq(
    '像素到齐后：新编码（法线映射）生效',
    await cdp.eval(
      "return [...document.querySelector('[data-testid=viewer-image-canvas]').getContext('2d').getImageData(1,0,1,1).data];",
    ),
    [128, 128, 0, 255],
  );
  report.ok(
    '像素到齐后：叠加按新运行的位姿重画',
    await cdp.eval(
      "return (await (await fetch(document.querySelector('img[alt=工件与点云投影]').src)).text()).includes('M4.5,5.5');",
    ),
  );
  await clickSelector(cdp, '[data-testid=viewer-image-export]');
  report.ok(
    '图像导出的 PNG 落成文件',
    await waitForDownload(ws, (name) => name.startsWith('image-result-') && name.endsWith('.png')),
  );
}

async function suiteCrossFrameProjection(cdp, report) {
  report.section('结果查看：跨坐标系叠图需要显式外参；点云组身份与标定图像投影');

  await fixture(cdp, 'image3d');
  await cdp.waitFor("document.querySelector('[aria-label=叠加工件]')?.options.length===2");
  if (!(await cdp.eval("return document.querySelector('[data-testid=image-result-tools]').open;")))
    await clickSelector(cdp, '[data-testid=image-result-tools] summary');
  await change(cdp, '[aria-label=叠加工件]', 'fixture:poses');
  await cdp.waitFor("document.querySelector('[aria-label=投影相机]')?.options.length===2");
  await change(cdp, '[aria-label=图像坐标系]', 'camera');
  await change(cdp, '[aria-label=投影相机]', 'fixture:camera');
  await cdp.waitFor(
    "document.querySelector('[data-testid=image-result-tools] [role=status]')?.textContent.includes('explicit')",
  );
  const transform = {
    fromFrame: 'world',
    toFrame: 'camera',
    matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  };
  await cdp.eval(
    `const input=document.querySelector('[aria-label=投影外参]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input, ${JSON.stringify(JSON.stringify(transform))});input.dispatchEvent(new Event('input',{bubbles:true}));return true;`,
  );
  await cdp.waitFor(
    "document.querySelector('[data-testid=image-result-tools] [role=status]')?.textContent==='' && document.querySelector('img[alt=工件与点云投影]')?.naturalWidth>0",
  );
  await clickSelector(cdp, '[data-testid=image-result-tools] summary');

  await fixture(cdp, 'cloudimage');
  await cdp.waitFor(
    "document.querySelector('[data-testid=viewer-camera] option[value=image]')?.disabled===false",
  );
  await change(cdp, '[data-testid=viewer-camera]', 'image');
  await cdp.waitFor("document.querySelector('[aria-label=投影点云组]')?.options.length===2");
  if (!(await cdp.eval("return document.querySelector('[data-testid=image-result-tools]').open;")))
    await clickSelector(cdp, '[data-testid=image-result-tools] summary');
  await change(cdp, '[aria-label=图像坐标系]', 'camera');
  await change(cdp, '[aria-label=投影相机]', 'fixture:camera');
  await change(cdp, '[aria-label=投影点云组]', 'fixture:groups');
  await change(cdp, '[aria-label=投影云组身份]', '乙');
  await cdp.waitFor(
    "document.querySelector('[data-testid=image-result-tools] [role=status]')?.textContent==='点云投影上限 10 万点，按身份着色' && document.querySelector('img[alt=工件与点云投影]')?.naturalWidth>0",
  );
  // 换组身份后叠加图会重画一次：旧的 blob 地址随之回收，读到旧图或读失败都等下一次
  const cloudSvg = await cdp.waitFor(
    "(async () => { try { const svg = await (await fetch(document.querySelector('img[alt=工件与点云投影]').src)).text(); return (svg.match(/<circle/g) ?? []).length === 1 ? svg : ''; } catch { return ''; } })()",
    { what: '点云投影的叠加图只剩一个点' },
  );
  report.ok(
    '点云投影只画选中的「乙」组：一个点、cx=7.5',
    cloudSvg.includes('cx="7.5"') && (cloudSvg.match(/<circle/g) ?? []).length === 1,
  );
}

async function suiteRunBindingsRefresh(cdp, report) {
  report.section('结果查看：同次运行完成后刷新延迟的绑定，不靠进度轮询、不被过期响应覆盖');

  await cdp.eval('window.__lyflow.stores.ui.getState().setAutoRun(false);return true;');
  await newDoc(cdp);
  await fixture(cdp, 'groups');
  await cdp.eval(`
    const bridge=window.__lyflow, execution=bridge.stores.execution;
    const full={parent:await bridge.transport.getOutputInfo('fixture-groups','parent'),fixture:await bridge.transport.getOutputInfo('fixture-groups','fixture')};
    const base={parent:full.parent,fixture:full.fixture.filter(output=>output.type==='PointCloud')};
    const late=full.fixture.filter(output=>output.type!=='PointCloud');
    const state=window.__bindingsProbe={calls:[],ready:false,hold:false,release:null,seq:0};
    const bindings=(runId,infos)=>({schemaVersion:1,type:'lyflow.RunBindings.v1',runId,entries:Object.entries(infos).flatMap(([nodeId,outputs])=>outputs.map(output=>({...output,nodeId,recordType:output.value?.type}))),missing:[]});
    bridge.transport.getOutputInfo=async(run,node)=>(state.ready?{...base,late}:base)[node]??[];
    bridge.transport.getRunBindings=async(run)=>{
      state.calls.push(run);
      if(state.hold&&run==='bindings-live') {state.hold=false;return new Promise(resolve=>{state.release=()=>resolve(bindings(run,{}));});}
      return bindings(run,state.ready?{...base,late}:base);
    };
    state.emit=(kind,event={})=>execution.getState().apply({schemaVersion:1,runId:execution.getState().runId,seq:state.seq++,kind,...event});
    state.begin=run=>{state.seq=0;execution.getState().beginRun(run,[],true);state.emit('run_started',{plan:['fixture','late'],targets:[],nodes:[]});state.emit('node_state',{nodeId:'fixture',state:'done',stats:{outputs:base.fixture}});state.emit('node_state',{nodeId:'late',state:'running'});};
    state.complete=()=>{state.ready=true;state.emit('node_state',{nodeId:'late',state:'done',stats:{outputs:late}});};
    state.begin('bindings-live');
    return true;
  `);
  await cdp.waitFor(
    "document.querySelector('.lyflow-viewer')?.dataset.run==='bindings-live' && window.__bindingsProbe.calls.includes('bindings-live')",
  );
  // 反向断言：绑定还没回来时分组来源下拉不该出现，留一拍让它有机会（错误地）出现
  await sleep(150);
  report.eq(
    '运行刚开始、绑定还没回来时，不出现点云分组来源下拉',
    await cdp.eval("return !!document.querySelector('[aria-label=点云分组来源]');"),
    false,
  );
  await cdp.eval('window.__bindingsProbe.complete();return true;');
  await cdp.waitFor(
    "[...document.querySelectorAll('[aria-label=点云分组来源] option')].some(option=>option.value==='late:groups')",
    { timeoutMs: 2500 },
  );
  const settled = await cdp.eval('return window.__bindingsProbe.calls.length;');
  await cdp.eval(
    `for(let n=0;n<20;n++){window.__bindingsProbe.emit('node_progress',{nodeId:'fixture',progress:n/20});window.__bindingsProbe.emit('log',{level:'info',message:'not an output change'});}return true;`,
  );
  // 反向断言：进度与日志事件不该再触发绑定请求，留一拍让它有机会（错误地）发出
  await sleep(120);
  report.eq(
    '进度与日志事件不触发新的绑定请求',
    await cdp.eval('return window.__bindingsProbe.calls.length;'),
    settled,
  );
  await cdp.eval(
    `window.__bindingsProbe.hold=true;window.__bindingsProbe.emit('node_state',{nodeId:'another',state:'done',stats:{outputs:[]}});return true;`,
  );
  await cdp.waitFor("typeof window.__bindingsProbe.release==='function'");
  await cdp.eval('window.__bindingsProbe.begin("bindings-next");return true;');
  await cdp.waitFor(
    "document.querySelector('.lyflow-viewer')?.dataset.run==='bindings-next' && [...document.querySelectorAll('[aria-label=点云分组来源] option')].some(option=>option.value==='late:groups')",
  );
  await cdp.eval('window.__bindingsProbe.release();return true;');
  // 反向断言：放行的过期响应不该把新运行已有的 late 选项冲掉，留一拍让它有机会（错误地）覆盖
  await sleep(150);
  report.ok(
    '放行过期的绑定响应后，新运行的 late:groups 选项还在',
    await cdp.eval(
      "return [...document.querySelectorAll('[aria-label=点云分组来源] option')].some(option=>option.value==='late:groups');",
    ),
  );
}

export const resultViewerSuites = [
  suiteNativeResults,
  suiteImageEpoch,
  suiteCrossFrameProjection,
  suiteRunBindingsRefresh,
];
