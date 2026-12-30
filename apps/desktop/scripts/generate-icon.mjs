// 生成占位图标 build/icon.png（512x512 深色底+白色 P），纯 Node 无依赖。
// 正式图标设计好后直接替换 build/icon.png 并删掉本脚本的调用即可。
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
const S=512, px=Buffer.alloc(S*S*4);
const bg=[31,41,55,255], fg=[255,255,255,255];
function rect(x0,y0,x1,y1,c){for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){const i=(y*S+x)*4;px.set(c,i);}}
rect(0,0,S,S,bg);
// P: 竖笔 + 上横 + 右竖 + 中横
rect(170,120,220,392,fg); rect(170,120,350,170,fg); rect(300,120,350,270,fg); rect(170,220,350,270,fg);
const raw=Buffer.alloc(S*(S*4+1));
for(let y=0;y<S;y++){raw[y*(S*4+1)]=0;px.copy(raw,y*(S*4+1)+1,y*S*4,(y+1)*S*4);}
function chunk(type,data){const len=Buffer.alloc(4);len.writeUInt32BE(data.length);const td=Buffer.concat([Buffer.from(type),data]);let crc=0xffffffff;for(const b of td){crc^=b;for(let k=0;k<8;k++)crc=(crc>>>1)^(0xedb88320&-(crc&1));}const cb=Buffer.alloc(4);cb.writeUInt32BE((crc^0xffffffff)>>>0);return Buffer.concat([len,td,cb]);}
const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(S,0);ihdr.writeUInt32BE(S,4);ihdr[8]=8;ihdr[9]=6;
const png=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
mkdirSync(new URL('../build/',import.meta.url),{recursive:true});
writeFileSync(new URL('../build/icon.png',import.meta.url),png);
console.log('build/icon.png written',png.length,'bytes');
