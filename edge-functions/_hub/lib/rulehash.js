export function ruleHash(rules, provider) {
const { auto_complete, endpoint_urls } = provider || {};
const json = JSON.stringify(auto_complete === undefined && !endpoint_urls
? rules || {} : { rules, auto_complete, endpoint_urls });
let h = 0x811c9dc5;
for (let i = 0; i < json.length; i++) {
h ^= json.charCodeAt(i);
h = Math.imul(h, 0x01000193);
}
return (h >>> 0).toString(16).padStart(8, '0');
}