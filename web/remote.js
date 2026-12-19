"use strict";

// MQTT 3.1.1 over the same brokers and encrypted topics as Android.
function createCherenoRemote({ownerOnly = false} = {}) {
  const allowedRoles = ownerOnly ? ["owner"] : ["viewer","operator"];
  const endpoints = [
    ["public.cloud.shiftr.io","wss://public.cloud.shiftr.io/mqtt"],
    ["broker.hivemq.com","wss://broker.hivemq.com:8884/mqtt"],
    ["broker.emqx.io","wss://broker.emqx.io:8084/mqtt"],
    ["test.mosquitto.org","wss://test.mosquitto.org:8081/mqtt"],
    ["broker-cn.emqx.io","wss://broker-cn.emqx.io:8084/mqtt"],
    ["mqttgo.io","wss://mqttgo.io:8084/mqtt"],
  ];
  const encode = new TextEncoder(), decode = new TextDecoder();
  const random = size => crypto.getRandomValues(new Uint8Array(size));
  const hex = bytes => Array.from(bytes,b => b.toString(16).padStart(2,"0")).join("");
  const from64 = value => Uint8Array.from(atob(value),c => c.charCodeAt(0));
  const epoch = () => Math.floor(Date.now()/1000);
  const abort = () => new DOMException("Отменено","AbortError");
  function concat(...parts) {
    const bytes = new Uint8Array(parts.reduce((n,p) => n + p.length,0));
    let offset = 0;
    for (const part of parts) { bytes.set(part,offset); offset += part.length; }
    return bytes;
  }
  const text = value => {
    const bytes = encode.encode(value);
    return concat([bytes.length >> 8,bytes.length & 255],bytes);
  };
  function packet(type, ...parts) {
    const body = concat(...parts), header = [type];
    let remaining = body.length;
    do {
      let byte = remaining & 127;
      remaining = Math.floor(remaining / 128);
      header.push(remaining ? byte | 128 : byte);
    } while (remaining);
    return concat(header,body);
  }

  class Broker {
    constructor(host, url, profile, clientId) {
      this.host = host;
      this.profile = profile;
      this.boot = this.session = "";
      this.offset = 0;
      const socketId = hex(random(12));
      this.client = clientId || socketId;
      this.tx = "chereno/v3/" + profile.room + "/" + profile.device + "/request";
      this.rx = this.tx.replace(/request$/,"reply/" + this.client);
      this.buffer = new Uint8Array();
      this.socket = new WebSocket(url,"mqtt");
      this.socket.binaryType = "arraybuffer";
      this.socket.onmessage = event => this.received(new Uint8Array(event.data));
      this.socket.onclose = this.socket.onerror = () => this.close();
      this.socket.onopen = () => {
        const demo = host === "public.cloud.shiftr.io";
        this.socket.send(packet(16,text("MQTT"),[4,demo ? 194 : 2,0,30],
          text("cw"+socketId.slice(0,18)),demo ? concat(text("public"),text("public")) : []));
      };
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      if (this.waiter) this.waiter.reject(new TypeError("Соединение с сервером прервано."));
      this.socket.close();
    }

    received(bytes) {
      this.buffer = concat(this.buffer,bytes);
      while (this.buffer.length >= 2) {
        const type = this.buffer[0];
        let pos = 1, length = 0, digit;
        do {
          if (pos > 4 || length > 65536) { this.close(); return; }
          if (pos === this.buffer.length) return;
          digit = this.buffer[pos];
          length += (digit & 127) * 128 ** (pos++ - 1);
        } while (digit & 128);
        if (length > 65536) { this.close(); return; }
        if (this.buffer.length < pos + length) return;
        const data = this.buffer.slice(pos,pos+length);
        this.buffer = this.buffer.slice(pos+length);
        if (type === 32 && data.length === 2 && data[1] === 0) {
          this.socket.send(packet(130,[0,1],text(this.rx),[0]));
        } else if (type === 144 && data.length === 3 && data[0] === 0 && data[1] === 1 && data[2] === 0) {
          this.ready = true;
          this.waiter?.resolve(true);
        } else if (type === 48) {
          this.reply(data);
        }
      }
    }

    async reply(data) {
      const expected = this.waiter;
      if (!expected?.id || data.length < 31) return;
      const length = data[0]*256 + data[1];
      if (decode.decode(data.subarray(2,length+2)) !== this.rx || data[length+2] !== 1) return;
      try {
        const wire = data.subarray(length+2);
        const clear = await crypto.subtle.decrypt({name:"AES-GCM",iv:wire.subarray(1,13),
          additionalData:encode.encode(this.rx)},this.profile.key,wire.subarray(13));
        const received = JSON.parse(decode.decode(clear));
        if (expected !== this.waiter || received.id !== expected.id ||
            !/^[a-f0-9]{32}$/.test(received.boot) || !Number.isFinite(received.time)) return;
        this.boot = received.boot;
        this.session = received.session || "";
        this.offset = received.time - epoch();
        if (received.code === 200) expected.resolve(received.body);
        else {
          const error = new Error(received.body?.msg || "Плата отклонила запрос.");
          error.status = received.code;
          expected.reject(error);
        }
      } catch (_) { /* Ignore unauthenticated broker traffic. */ }
    }

    wait(id, timeout, signal, send) {
      if (signal?.aborted) return Promise.reject(abort());
      if (this.closed) return Promise.reject(new TypeError("Сервер отключён."));
      return new Promise((resolve,reject) => {
        const end = (fn,value) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort",cancel);
          this.waiter = null;
          fn(value);
        };
        const fail = error => end(reject,error);
        const cancel = () => fail(abort());
        const timer = setTimeout(() => fail(new TypeError("ESP не ответила через сервер.")),timeout);
        this.waiter = {id,resolve:value => end(resolve,value),reject:fail};
        signal?.addEventListener("abort",cancel,{once:true});
        try { send?.(); } catch (error) { fail(error); }
      });
    }

    async call(op, args, signal) {
      const id = hex(random(16)), iv = random(12), now = epoch() + this.offset;
      const clear = encode.encode(JSON.stringify({...args,id,op,client:this.client,
        boot:this.boot,session:this.session,ts:now,expires:now+20}));
      const sealed = await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:encode.encode(this.tx)},
        this.profile.key,clear);
      return this.wait(id,op === "ping" ? 5200 : 8000,signal,() =>
        this.socket.send(packet(48,text(this.tx),[1],iv,new Uint8Array(sealed))));
    }

    async probe() {
      if (!this.ready) await this.wait(null,4500);
      const ping = await this.call("ping",{});
      if (!ping?.fw || !this.session) throw new TypeError("ESP не подтвердила соединение.");
      return this;
    }
  }

  let profile, active, candidates = [], generation = 0, pending = Promise.resolve(), role = "";
  function close() {
    generation++;
    active?.close();
    candidates.forEach(candidate => candidate.close());
    candidates = [];
    active = profile = null;
    role = "";
    pending = Promise.resolve();
  }

  async function open(invitation, clientId) {
    close();
    if (invitation?.v !== 2 || (invitation.role != null && !allowedRoles.includes(invitation.role)) ||
        !/^[a-f0-9]{24}$/.test(invitation.room) || !/^[a-f0-9]{24}$/.test(invitation.device)) {
      throw new Error("Нужно приглашение наблюдателя или оператора.");
    }
    const raw = from64(invitation.key || "");
    if (raw.length !== 32) throw new Error("Приглашение повреждено.");
    const key = await crypto.subtle.importKey("raw",raw,"AES-GCM",false,["encrypt","decrypt"]);
    profile = {room:invitation.room,device:invitation.device,key,clientId};
  }

  function manualProfile(room,device,key) {
    room = room.trim().toLowerCase();
    device = device.trim().toLowerCase();
    key = key.replace(/\s/g,"").toLowerCase();
    if (!/^[a-f0-9]{24}$/.test(room)) throw new Error("В поле «Канал» нужно 24 символа от 0 до 9 и от A до F.");
    if (!/^[a-f0-9]{24}$/.test(device)) throw new Error("В поле «ID профиля» нужно 24 символа от 0 до 9 и от A до F.");
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Введите ключ из 64 символов от 0 до 9 и от A до F.");
    const bytes = key.match(/../g).map(value => parseInt(value,16));
    return {v:2,room,device,key:btoa(String.fromCharCode(...bytes))};
  }

  async function select() {
    const current = generation;
    const group = endpoints.map(([host,url]) => new Broker(host,url,profile,profile.clientId));
    candidates = group;
    let winner;
    try {
      winner = await Promise.any(group.map(broker => broker.probe()));
      if (current !== generation) throw abort();
      return winner;
    } catch (error) {
      if (current !== generation) throw abort();
      throw new Error("ESP пока не ответила через интернет. Проверьте приглашение и связь установки.");
    } finally {
      group.filter(broker => broker !== winner || current !== generation).forEach(broker => broker.close());
      if (candidates === group) candidates = [];
    }
  }

  async function call(op,args,signal) {
    const current = generation;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted || current !== generation) throw abort();
      try {
        if (!active || active.closed) active = await select();
        if (op === "cmd") await active.call("ping",{},signal);
        return await active.call(op,args,signal);
      } catch (error) {
        if (signal?.aborted || current !== generation || error.status || op === "cmd" || attempt) throw error;
        active?.close();
        active = null;
      }
    }
  }

  async function perform(path, options, current) {
    const {body,signal} = options;
    if (!profile) throw new Error("Откройте приглашение.");
    const rpc = (op,args) => {
      const result = pending.then(() => {
        if (current !== generation || signal?.aborted) throw abort();
        return call(op,args,signal);
      });
      pending = result.catch(() => {});
      return result;
    };
    if (path === "/state") {
      const state = await rpc("state",{});
      if (current !== generation || signal?.aborted) throw abort();
      role = state?.permissions?.role;
      if (!allowedRoles.includes(role)) {
        close();
        throw Object.assign(new Error("Веб-панель принимает приглашения оператора и просмотра."),{status:403});
      }
      return state;
    }
    if (!allowedRoles.includes(role)) throw new Error("Сначала войдите в установку.");
    if (path === "/cmd" && (role === "operator" || role === "owner")) return rpc("cmd",body);
    const params = new URL(path,"https://local.invalid").searchParams;
    if (path.startsWith("/hist?")) return rpc("hist",{hours:Number(params.get("h"))});
    if (path.startsWith("/log?")) {
      const arg = params.get("arg"), stream = new TextDecoder();
      let offset = 0, limit = 0, stamp = "", output = "";
      while (true) {
        // Give queued readings and controls a turn between SD chunks.
        const file = await rpc("log",{arg,offset,limit,stamp});
        if (!stamp) { stamp = file.stamp; limit = file.size; }
        const bytes = from64(file.data);
        if (file.stamp !== stamp || file.size !== limit || file.offset !== offset ||
            limit > 1024*1024 || offset + bytes.length > limit || (!bytes.length && !file.eof)) {
          throw new Error("Не удалось прочитать дневной журнал целиком.");
        }
        output += stream.decode(bytes,{stream:!file.eof});
        offset += bytes.length;
        if (file.eof && offset === limit) return output;
        if (file.eof) throw new Error("Передача дневного журнала оборвалась.");
      }
    }
    throw new Error("Операция недоступна для этого профиля.");
  }

  function request(path,options) {
    return perform(path,options,generation);
  }
  function verifyWithActiveClient(verify) {
    const current = generation;
    const result = pending.then(() => {
      if (current !== generation || !active || active.closed) throw new Error("Дождитесь связи с установкой.");
      return verify(active.client);
    });
    pending = result.catch(() => {});
    return result;
  }

  return {open,close,request,manualProfile,verifyWithActiveClient};
}

if (typeof module === "object" && module.exports) module.exports = {createCherenoRemote};
else globalThis.cherenoRemote = createCherenoRemote();
