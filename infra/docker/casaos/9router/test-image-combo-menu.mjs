import assert from 'node:assert/strict';
import { enableImageMenu } from './patch-image-combo-menu.mjs';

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
