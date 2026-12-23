import mongoose from 'mongoose';
import {loadConfig} from '../server/src/config/env.js';
import {MongoRepository,initializeDatabase} from '../server/src/repositories/mongo.js';
export function databaseConfig(env=process.env){
  if(!env.MONGODB_URI?.trim())throw new Error('Set MONGODB_URI to a MongoDB replica set or Atlas URI.');
  return {mongoUri:env.MONGODB_URI.trim()};
}
export async function connect({databaseOnly=false}={}){
  const config=databaseOnly?databaseConfig():loadConfig();
  try{
    await mongoose.connect(config.mongoUri,{serverSelectionTimeoutMS:10000,autoIndex:false});
    const hello=await mongoose.connection.db.admin().command({hello:1});
    if(!hello.setName&&hello.msg!=='isdbgrid')throw new Error('A MongoDB replica set or Atlas is required.');
    await initializeDatabase();
    return {config,repo:new MongoRepository(),close:()=>mongoose.disconnect()};
  }catch(error){await mongoose.disconnect();throw error;}
}
