import http from "node:http";
http.createServer((q,s)=>{s.end("ok")}).listen(4198, "127.0.0.1", ()=>console.log("CHILD_UP"));
