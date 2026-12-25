const test=require('node:test');const assert=require('node:assert/strict');const express=require('express');const request=require('supertest');
test('media gateway forwards the existing JWT and idempotency key, preserves vector bytes, and never duplicates /api/v1',async()=>{
 const authPath=require.resolve('../src/middleware/verifySuperAdmin');const saved=require.cache[authPath];require.cache[authPath]={id:authPath,filename:authPath,loaded:true,exports:{verifySuperAdminMiddleware:(req,res,next)=>req.get('Authorization')?next():res.sendStatus(401)}};
 const oldFetch=global.fetch,oldBase=process.env.SCHOOL_CURRICULUM_API_URL,calls=[];
 global.fetch=async(url,options)=>{calls.push({url,options});return new Response('<svg>vector-test</svg>',{headers:{'Content-Type':'image/svg+xml'}});};
 try{
  const app=express();app.use(express.json());app.use('/media',require('../src/routes/superadmin/media'));
  assert.equal((await request(app).get('/media')).status,401);
  process.env.SCHOOL_CURRICULUM_API_URL='https://canonical.test/api/v1';const artifact=await request(app).get('/media/qr/qr-id/artifact?format=svg').set('Authorization','Bearer test-workforce');assert.equal(artifact.status,200);assert.equal(Buffer.isBuffer(artifact.body)?artifact.body.toString():artifact.text,'<svg>vector-test</svg>');assert.equal(artifact.headers['cache-control'],'private, no-store');assert.equal(calls[0].url,'https://canonical.test/api/v1/curriculum/authoring/media/qr/qr-id/artifact?format=svg');assert.equal(calls[0].options.headers.authorization,'Bearer test-workforce');
  process.env.SCHOOL_CURRICULUM_API_URL='https://canonical.test';await request(app).post('/media').set('Authorization','Bearer test-workforce').set('Idempotency-Key','stable-key-1').send({title:'Numbers'});assert.equal(calls[1].url,'https://canonical.test/api/v1/curriculum/authoring/media/');assert.equal(calls[1].options.headers['idempotency-key'],'stable-key-1');assert.equal(JSON.parse(calls[1].options.body).title,'Numbers');
  const bytes=Buffer.from([80,75,3,4,0,128,255]);
  global.fetch=async(url,options)=>{
    calls.push({url,options});
    return new Response(bytes,{headers:{'Content-Type':'application/zip'}});
  };
  const exported=await request(app).post('/media/smartqr/export')
    .set('Authorization','Bearer test-workforce').send({mode:'T',pages:[{id:'test',revision:2}]})
    .buffer(true).parse((res,done)=>{
      const chunks=[];
      res.on('data',chunk=>chunks.push(chunk));
      res.on('end',()=>done(null,Buffer.concat(chunks)));
    });
  assert.equal(calls[2].url,'https://canonical.test/api/v1/curriculum/authoring/media/smartqr/export');
  assert.equal(JSON.parse(calls[2].options.body).pages[0].revision,2);
  assert.deepEqual(exported.body,bytes);
  assert.equal(exported.headers['cache-control'],'private, no-store');
  const route = '/media/smartqr/v2/pools/11111111-1111-4111-8111-111111111111/workbook';
  const data = {filename:'SmartQR-PROOF.xlsx',workbook:bytes.toString('base64'),revision:2};
  global.fetch = async (url,options) => {
    calls.push({url,options});
    return Response.json({success:true,data});
  };
  assert.equal((await request(app).post(route).send({revision:1})).status,401);
  const excel = await request(app).post(route).set('Authorization','Bearer test-workforce')
    .set('Idempotency-Key','stable-key-2').send({revision:1,first:1});
  assert.equal(calls[3].url,'https://canonical.test/api/v1/curriculum/authoring'+route);
  assert.equal(calls[3].options.headers['idempotency-key'],'stable-key-2');
  assert.deepEqual(excel.body.data,data);
  assert.equal(excel.headers['cache-control'],'private, no-store');
  for (const op of ['provision','workbooks','lookup']) {
    const path = '/media/smartqr/v2/pools/'+op;
    const body = op === 'lookup' ? {payload:'SIMS1T-'+'A'.repeat(32),editor:true} : {edition:'v1',snapshot:'a'.repeat(64)};
    const response = await request(app).post(path).set('Authorization','Bearer test-workforce')
      .set('Idempotency-Key','batch-'+op).send(body);
    const call = calls.at(-1);
    assert.equal(call.url,'https://canonical.test/api/v1/curriculum/authoring'+path);
    assert.equal(call.options.headers['idempotency-key'],'batch-'+op);
    assert.deepEqual(JSON.parse(call.options.body),body);
    assert.equal(response.headers['cache-control'],'private, no-store');
  }
  const pubPath=route.replace('/workbook','/lessonSavePublish');
  const pubBody={id:'11111111-1111-4111-8111-111111111111',revision:5,reason:'SCAN-1',lesson:{title:'Adding'},previewed:true};
  const published=await request(app).post(pubPath).set('Authorization','Bearer test-workforce')
    .set('Idempotency-Key','publish-from-book').send(pubBody);
  assert.equal(calls.at(-1).url,'https://canonical.test/api/v1/curriculum/authoring'+pubPath);
  assert.equal(calls.at(-1).options.headers['idempotency-key'],'publish-from-book');
  assert.deepEqual(JSON.parse(calls.at(-1).options.body),pubBody);
  assert.equal(published.headers['cache-control'],'private, no-store');
  global.fetch=async()=>{throw Error('private credentials must not appear in errors');};const failed=await request(app).get('/media').set('Authorization','Bearer test-workforce');assert.equal(failed.status,502);assert.equal(failed.body.code,'MEDIA_UNREACHABLE');assert(!failed.text.includes('credentials'));
 }finally{global.fetch=oldFetch;if(oldBase===undefined)delete process.env.SCHOOL_CURRICULUM_API_URL;else process.env.SCHOOL_CURRICULUM_API_URL=oldBase;if(saved)require.cache[authPath]=saved;else delete require.cache[authPath];}
});
