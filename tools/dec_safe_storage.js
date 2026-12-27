const crypto=require('crypto'),fs=require('fs');
const [,,pass,file]=process.argv;
const buf=fs.readFileSync(file);
const data=buf.subarray(3), iv=data.subarray(0,16), ct=data.subarray(16);
const key=crypto.pbkdf2Sync(Buffer.from(pass,'utf8'),'saltysalt',1003,16,'sha1');
const d=crypto.createDecipheriv('aes-128-cbc',key,iv);
console.log(Buffer.concat([d.update(ct),d.final()]).toString('utf8'));
