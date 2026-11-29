#!/usr/bin/env node
import { access, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';

const base='https://ai-agent-bridge.khaledwalid164.workers.dev';
async function http(path){try{const r=await fetch(base+path);return {ok:r.ok,status:r.status}}catch{return {ok:false,status:'offline'}}}
function command(name,args=['--version']){const r=spawnSync(name,args,{encoding:'utf8',windowsHide:true});return r.status===0?(r.stdout||r.stderr).trim().split(/\r?\n/)[0]:'missing'}
const checks={health:await http('/health'),status:await http('/status'),agentCard:await http('/.well-known/agent-card.json'),goose:command('goose'),ccConnect:command('cc-connect'),a2abridge:command('a2abridge'),workspace:(await stat('E:\\AI-Workspace').catch(()=>null))?'available':'missing'};
for(const skill of ['graphify','llm-council'])checks[`skill_${skill}`]=(await access(`${process.env.USERPROFILE}\\.agents\\skills\\${skill}\\SKILL.md`).then(()=>true).catch(()=>false));
console.log(JSON.stringify(checks,null,2));
if(!checks.health.ok||!checks.agentCard.ok)process.exitCode=1;
