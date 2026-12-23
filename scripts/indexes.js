import {connect} from './database.js';
const {close}=await connect({databaseOnly:true});console.log('Collections, indexes and atomic request counters are initialized.');await close();
