import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionLabels } from '../server/session-labels.mjs';
test('only named routes with an assigned agent contribute plain labels, without credentials or delivery details',()=>{
  const telegram = {chatTitle:' Room ',chatId:'10',agentId:'a',topicId:5,topicName:'Cats',private:'secret'};
  const state={connections:[{id:'default',name:'Main',mappings:[telegram,{...telegram,agentId:null}]},
    {id:'bot',name:'Other',transportType:'telegram',mappings:[{...telegram,topicName:'',topicId:null}]},
    {id:'d',transportType:'discord',mappings:[{...telegram,channelId:'22'}, {...telegram,sessionId:'owned'}]}]};
  assert.deepEqual(sessionLabels(state).labels,[
    {agentId:'a',sessionId:'telegram:10:5',label:'Telegram · Room · Cats',disambiguator:'Main'},
    {agentId:'a',sessionId:'telegram:bot:10:root',label:'Telegram · Room',disambiguator:'Other'},
    {agentId:'a',sessionId:'discord:d:22',label:'Discord · Room',disambiguator:''},
    {agentId:'a',sessionId:'owned',label:'Discord · Room',disambiguator:''},
  ]);
});
import { createSwitchboardService } from '../server/connections.mjs';
test('label endpoint reads current /new sessions including inherited topics without exposing private mapping data', async()=>{
  const settings = { connections:[{id:'default',name:'Telegram'}], mappings:[
    {agentId:'a',chatId:'7',chatTitle:'Chat',sessions:{'7:root':{sessionId:'current'},'7:8':{sessionId:'topic'},'7:9':{sessionId:'superseded'}}},
    {agentId:'b',chatId:'7',chatTitle:'Chat',topicId:9,sessions:{'7:9':{sessionId:'override',historyAfter:123}}},
  ] };
  const service = createSwitchboardService({context:{agents:{},secrets:{},settings:{get:async key=>settings[key],set:async()=>assert.fail()}}});
  assert.deepEqual((await service.sessionLabels()).labels, [
    {agentId:'a',sessionId:'current',label:'Telegram · Chat',disambiguator:'Telegram'},
    {agentId:'a',sessionId:'topic',label:'Telegram · Chat · 8',disambiguator:'Telegram'},
    {agentId:'b',sessionId:'override',label:'Telegram · Chat · 9',disambiguator:'Telegram'},
  ]);
});
