// Nullable source fields allow the recognizer to report an illegible value.
const text={type:['string','null']};
const integer={type:['integer','null']};
const confidence={type:['string','null'],enum:['high','medium','low',null]};
const list=items=>({type:'array',items});
const object=properties=>({type:'object',additionalProperties:false,properties,required:Object.keys(properties)});
export const extractionFormats={
  meter_reading:object({value:text,unit:text,register:text,observedAt:text,serial:text,confidence}),
  inspection_note:object({summary:text,defects:list(object({node:text,description:text,severity:text})),materials:list({type:'string'}),durationMinutes:integer,confidence}),
  invoice_document:object({invoiceNumber:text,periodFrom:text,periodTo:text,supplier:text,currency:text,
    lines:list(object({label:text,quantity:text,unit:text,amountK:integer})),confidence})
};
