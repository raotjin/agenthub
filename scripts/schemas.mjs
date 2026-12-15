import fs from 'node:fs'
import { z } from 'zod'
import { bundle, catalog, lockfile, manifest, json } from '../dist/model.js'

fs.mkdirSync('schemas',{recursive:true})
for (const [name,schema] of Object.entries({bundle,catalog,lockfile,manifest}))
  fs.writeFileSync('schemas/'+name+'.schema.json', json(z.toJSONSchema(schema,{target:'draft-2020-12'})))
