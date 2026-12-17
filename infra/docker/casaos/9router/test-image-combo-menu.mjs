import assert from 'node:assert/strict';
import { enableImageMenu, enableSpeechMenu } from './patch-image-combo-menu.mjs';

const source = 'let m=new Set([]),x={image:"image-combo",tts:"tts-combo"};return {visible:m.has(kind),href:"/dashboard/media-providers/combo/"+e.id,className:"text-sm font-mono font-medium flex-1 truncate",children:e.name}';
const patched = enableImageMenu(source);
const render = new Function('kind', 'e', patched);
assert.equal(render('image', {name:'amadeus-image'}).children, 'Kurisu · amadeus-image');
assert.equal(render('image', {name:'other'}).children, 'other');
assert.equal(render('image', {id:'test'}).href, '/dashboard/media-providers/combo/test');
assert.equal(render('image', {}).visible, true);
assert.equal(render('tts', {}).visible, false);
assert.equal(enableImageMenu(patched), patched);
assert.throws(() => enableImageMenu(source + source), /drift/);
assert.throws(() => enableImageMenu(''), /drift/);
console.log('IMAGE_COMBO_MENU=passed');

for (const server of [false, true]) {
  const [page, kind, runtime, hooks] = server ? ['q','a','d','h'] : ['f','e','i','o'];
  const input = `function ${page}(){let{kind:${kind}}=params;(0,${hooks}.useState)();return(0,${runtime}.jsxs)("div",{className:"flex flex-col gap-6",children:[]})}`;
  const menu = enableSpeechMenu(input, server);
  const jsx = (type, props) => ({ type, props });
  const show = new Function('params', runtime, hooks, menu + 'return ' + page + '().props.children[0]');
  for (const id of ['image', 'tts', 'stt']) {
    const result = show({kind:id}, {jsx, jsxs:jsx}, {useState(){}});
    if (id === 'image') assert.equal(result, false);
    else assert.equal(result.props.kind, id);
  }
  assert.equal(enableSpeechMenu(menu, server), menu);
  assert.throws(() => enableSpeechMenu(input, !server), /drift/);
}
console.log('SPEECH_MENU=passed');
