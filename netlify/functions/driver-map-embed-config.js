/* This is a public browser key, restricted to Maps Embed API and the driver site.
   Never set this variable to a server key or a key for paid APIs. */
exports.handler=async(event)=>{
 if(event.httpMethod!=="GET")return {statusCode:405,headers:{Allow:"GET"},body:"Method not allowed"};
 const apiKey=String(process.env.DRIVER_MAPS_EMBED_BROWSER_KEY||"").trim();
 return {statusCode:200,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"},body:JSON.stringify({apiKey:apiKey||null})};
};
