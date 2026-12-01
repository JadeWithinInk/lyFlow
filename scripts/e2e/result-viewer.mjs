// 结果查看（HTTP 宿主）：原生 Pose3D、STL 采样的科学图像端口、点云组选择、SceneSpec 导出，
// 以及图像元信息与像素延迟到达时的运行归属。复用 e2e:http 的外部 React 宿主、桩服务器与浏览器，由 http.mjs 汇总。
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
  const rec=(type,data)=>({kind:'Record',type,data});
  const stat=(port,type,value,n=1,sourceCloudId)=>({port,type,value,elementCount:n,byteSize:0,...(sourceCloudId?{sourceCloudId}:{})});
  const group=rec('cloud.Groups.v1',{sourceCloudId:id,pointCount:3,frame:'camera',unit:'m',groups:[{id:'甲',offset:0,count:2},{id:'乙',offset:2,count:1}]});
  const imageValue={kind:'Image',width:8,height:8,channels:1,depth:'u8'};
  const normalValue={kind:'Image',width:8,height:8,channels:3,depth:'f32'};
  let infos={};
  if(${JSON.stringify(kind)}==='groups') infos={parent:[stat('cloud','PointCloud',undefined,3,id)],fixture:[stat('cloud','PointCloud',undefined,1,'7'),stat('groups','Record',group),stat('indices','Indices',undefined,3)]};
  else if(${JSON.stringify(kind)}==='scene') infos={fixture:[stat('scene','Record',rec('visualization.SceneSpec.v1',{schemaVersion:1,frame:{id:'profile',unit:'mm',axes:['u','h'],yDirection:'down'},layers:[{id:'circle',frame:{id:'profile',unit:'mm',axes:['u','h'],yDirection:'down'},kind:'circle',center:[2,3],radius:1,color:'#5ec9d8'},{id:'name',frame:{id:'profile',unit:'mm',axes:['u','h'],yDirection:'down'},kind:'text',position:[2,3],text:'中文<script>',color:'#5ec9d8'}]}))]};
  else infos={fixture:[stat('image','Image',imageValue,64),stat('normal','Image',normalValue,64),stat('quality','Record',rec('image.ModelProjection.v1',{outputs:{normal:{encoding:'camera-unit-vector-xyz'}}}))]};
  const cloud=(which,cap)=>{const total=which==='parent'?3:1, stride=cap>0?Math.max(1,Math.ceil(total/cap)):1, count=Math.ceil(total/stride), buf=new ArrayBuffer(40+count*12),v=new DataView(buf); v.setUint32(0,0x4350594c,true);v.setUint32(4,count,true);v.setUint32(8,total,true);new Float32Array(buf,16,6).set([0,0,1,2,0,1]); for(let n=0;n<count;n++)new Float32Array(buf,40+n*12,3).set([n*stride,0,1]);return buf;};
  bridge.transport.getRuntimeCapabilities=async()=>({schemaVersion:1,resultBindings:true,cloudSampling:'ordered-stride-v1'});
  bridge.transport.getRunBindings=async(runId)=>({schemaVersion:1,type:'lyflow.RunBindings.v1',runId,entries:Object.entries(infos).flatMap(([nodeId,outputs])=>outputs.map(o=>({...o,nodeId,recordType:o.value?.type}))),missing:[]});
  bridge.transport.getOutputInfo=async(run,node)=>infos[node]??[];
  bridge.transport.getOutputCloud=async(run,node,port,cap)=>cloud(node,cap);
  bridge.transport.getOutputIndices=async()=>{const b=new ArrayBuffer(36),h=new DataView(b);h.setUint32(0,0x5849594c,true);h.setUint32(4,3,true);h.setUint32(8,3,true);h.setBigUint64(16,BigInt(id),true);new Int32Array(b,24,3).set([0,2,1]);return b;};
  bridge.transport.getOutputImage=async(run,node,port)=>{const normal=port==='normal',channels=normal?3:1,bytes=normal?4:1,b=new ArrayBuffer(48+64*channels*bytes),h=new DataView(b);[0x4d49594c,8,8,channels,bytes,0,8,8,0,8,8*channels*bytes,0].forEach((n,i)=>h.setUint32(i*4,n,true));if(normal){const p=new Float32Array(b,48);for(let n=1;n<64;n++)p.set([0,0,-1],n*3);}else new Uint8Array(b,48).fill(80);return b;};
  const op={id:'fixture.op',version:'1.0.0',label:'结果查看夹具',category:'test',inputs:[],outputs:infos.fixture.map(o=>({name:o.port,type:o.type,required:true})),params:[]};
  const m=manifest.getState();manifest.setState({operatorsById:new Map([...m.operatorsById,[op.id,op]]),coreInfo:{...m.coreInfo,generation:(m.coreInfo?.generation??0)+1}});
  graph.getState().loadDoc({schemaVersion:1,id:'fixture',nodes:[{id:'fixture',op:op.id,params:{},ui:{position:{x:0,y:0}}}],edges:[]},null);
  execution.setState({runId:'fixture-'+${JSON.stringify(kind)},resultRunId:'fixture-'+${JSON.stringify(kind)},runStatus:'ok',preview:false,nodes:new Map([['fixture',{state:'done',errors:[],stats:{outputs:infos.fixture}}]])});
  ui.getState().setViewerContentPick(null); ui.getState().setSelection(['fixture'], []);
  return true;
`);

async function suiteNativeResults(cdp, report, ws) {
  report.section('结果查看：原生 Pose3D、STL 采样的图像端口、点云组选择、SceneSpec 导出');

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

  const modelGraphPath = path.join(dir, MODEL_GRAPH);
  const modelGraph = JSON.parse(fs.readFileSync(modelGraphPath, 'utf8'));
  await cdp.eval(
    `window.__lyflow.stores.graph.getState().loadDoc(${JSON.stringify(modelGraph)}, ${JSON.stringify(modelGraphPath)});return true;`,
  );
  await runAndWait(cdp, () => cdp.eval('return window.__lyflow.run();'));
  await select(cdp, 'render');
  await cdp.waitFor("document.querySelector('[aria-label=图像输出端口]')?.options.length===5");
  const imagePorts = ['mask', 'edge_mask', 'depth', 'normal'];
  const canvases = [];
  for (const imagePort of imagePorts) {
    await change(cdp, '[aria-label=图像输出端口]', imagePort);
    await cdp.waitFor(
      "document.querySelector('[data-testid=viewer-image-export]')?.disabled===false",
    );
    await waitCanvasPort(cdp, imagePort);
    canvases.push(
      await cdp.eval(
        "const c=document.querySelector('[data-testid=viewer-image-canvas]');return [c.width,c.height];",
      ),
    );
  }
  report.eq(
    '模型渲染的 mask、edge_mask、depth、normal 端口都画上了 1280×960 的画布',
    canvases,
    imagePorts.map(() => [1280, 960]),
  );

  await fixture(cdp, 'groups');
  await cdp.waitFor("document.querySelector('[aria-label=点云分组来源]')?.options.length===2");
  await change(cdp, '[aria-label=点云分组来源]', 'fixture:groups');
  await cdp.waitFor("document.querySelector('[aria-label=点云组身份]')?.options.length===3");
  await change(cdp, '[aria-label=点云组身份]', '乙');
  const picked = await cdp
    .waitFor("document.querySelector('.lyflow-viewer__count')?.textContent.startsWith('1 / 3')")
    .then(
      () => true,
      () => false,
    );
  report.ok(
    '选中点云组「乙」后 3D 视图只画这一组',
    picked,
    await cdp.eval("return document.querySelector('.lyflow-viewer__count')?.textContent ?? null;"),
  );

  await fixture(cdp, 'scene');
  await cdp.waitFor("document.querySelector('[data-testid=result-scene] img')?.naturalWidth>0");
  const sceneFrame = await cdp.eval(
    "return document.querySelector('[data-testid=result-scene]').textContent.includes('profile');",
  );
  await clickSelector(cdp, '[aria-label=放大结构化结果]');
  await clickSelector(cdp, '[data-testid=result-scene] a[download]');
  const svgSaved = await waitForDownload(ws, (name) => name.endsWith('.svg'));
  report.ok(
    'SceneSpec 结果带坐标系 profile，SVG 下载落成文件',
    sceneFrame && svgSaved,
    JSON.stringify({ sceneFrame, svgSaved }),
  );
}

async function suiteImageEpoch(cdp, report) {
  report.section('结果查看：元信息与像素延迟到达时，图像与导出同属一次运行');

  await fixture(cdp, 'image');
  await cdp.waitFor("document.querySelector('[aria-label=图像输出端口]') !== null");
  await change(cdp, '[aria-label=图像输出端口]', 'image');
  await cdp.waitFor(
    "document.querySelector('[data-testid=viewer-image-export]')?.disabled===false",
  );
  await waitCanvasPort(cdp, 'image');
  const pixelsA = await cdp.eval(
    "return [...document.querySelector('[data-testid=viewer-image-canvas]').getContext('2d').getImageData(0,0,1,1).data];",
  );
  await cdp.eval(`
  const t=window.__lyflow.transport, e=window.__lyflow.stores.execution;
  const oldInfo=t.getOutputInfo.bind(t),oldImage=t.getOutputImage.bind(t);
  const next=JSON.parse(JSON.stringify(e.getState().nodes.get('fixture').stats.outputs));
  Object.assign(next.find(o=>o.port==='image').value,{channels:3,depth:'f32'});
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
  await cdp.eval('window.__releaseMetadata();return true;');
  await cdp.waitFor(
    "window.__pixelsRequested===true && document.querySelector('[data-testid=viewer-image]').dataset.stale==='1'",
  );
  const pending = await cdp.eval(
    "return { exportDisabled: document.querySelector('[data-testid=viewer-image-export]').disabled, pixels: [...document.querySelector('[data-testid=viewer-image-canvas]').getContext('2d').getImageData(0,0,1,1).data] };",
  );
  report.ok(
    '像素还没到：PNG 导出置灰，画布仍是旧运行的像素',
    pending.exportDisabled === true && JSON.stringify(pending.pixels) === JSON.stringify(pixelsA),
    JSON.stringify({ pending, pixelsA }),
  );
  await cdp.eval('window.__releasePixels();return true;');
  await cdp.waitFor(
    "document.querySelector('[data-testid=viewer-image-export]').disabled===false && document.querySelector('[data-testid=viewer-image-canvas]').dataset.imageEpoch.startsWith('fixture-image-delayed|')",
  );
  report.eq(
    '像素到齐后：图像面板与导出都归新运行',
    await cdp.eval(
      "return document.querySelector('[data-testid=viewer-image-pane]').dataset.showingRun;",
    ),
    'fixture-image-delayed',
  );
}

export const resultViewerSuites = [suiteNativeResults, suiteImageEpoch];
