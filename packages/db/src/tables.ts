import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgTable, text, vector } from 'drizzle-orm/pg-core';
import type { Entities } from '@hongbi/schema';
export const relations={
  "users": {
    "unique": [
      [
        "username"
      ]
    ]
  },
  "sessions": {
    "links": [
      [
        "userId",
        "users"
      ]
    ]
  },
  "providers": {
    "links": [
      [
        "ownerId",
        "users"
      ]
    ]
  },
  "templates": {
    "links": [
      [
        "ownerId",
        "users"
      ]
    ]
  },
  "classes": {
    "links": [
      [
        "ownerId",
        "users"
      ]
    ],
    "unique": [
      [
        "code"
      ]
    ]
  },
  "batches": {
    "links": [
      [
        "ownerId",
        "users"
      ],
      [
        "classId",
        "classes"
      ],
      [
        "providerId",
        "providers"
      ]
    ]
  },
  "submissions": {
    "links": [
      [
        "batchId",
        "batches"
      ],
      [
        "studentId",
        "users"
      ]
    ],
    "unique": [
      [
        "batchId",
        "studentId"
      ]
    ]
  },
  "pages": {
    "links": [
      [
        "submissionId",
        "submissions"
      ]
    ],
    "unique": [
      [
        "submissionId",
        "page"
      ]
    ]
  },
  "alignments": {
    "links": [
      [
        "submissionId",
        "submissions"
      ]
    ],
    "unique": [
      [
        "submissionId"
      ]
    ]
  },
  "attempts": {
    "links": [
      [
        "submissionId",
        "submissions"
      ]
    ],
    "unique": [
      [
        "submissionId",
        "questionId",
        "revision"
      ]
    ]
  },
  "traces": {
    "links": [
      [
        "attempt_id",
        "attempts"
      ]
    ]
  },
  requests:{links:[['attemptId','attempts']]},
  "feedback": {
    "links": [
      [
        "attemptId",
        "attempts"
      ],
      [
        "reviewerId",
        "users"
      ]
    ]
  },
  "topics": {
    "links": [
      [
        "ownerId",
        "users"
      ]
    ]
  },
  "mistakes": {
    "links": [
      [
        "ownerId",
        "users"
      ],
      [
        "attemptId",
        "attempts"
      ]
    ],
    "unique": [
      [
        "ownerId",
        "attemptId"
      ]
    ]
  },
  "memberships": {
    "links": [
      [
        "classId",
        "classes"
      ],
      [
        "studentId",
        "users"
      ]
    ],
    "unique": [
      [
        "classId",
        "studentId"
      ]
    ]
  },
  "assignments": {
    "links": [
      [
        "classId",
        "classes"
      ],
      [
        "batchId",
        "batches"
      ]
    ],
    "unique": [
      [
        "batchId"
      ]
    ]
  }
} as const;
// SQL migrations own the generated FK/index columns; relations describes them for both repositories.
function table<K extends keyof Entities>(name:K){return pgTable(name==='feedback'?'review_feedback':name,{id:text().primaryKey(),body:jsonb().$type<Entities[K]>().notNull()},t=>[check(name+'_body_id',sql`${t.body}->>'id' = ${t.id}`)]);}
export const users=table('users');
export const sessions=table('sessions');
export const providers=table('providers');
export const templates=table('templates');
export const classes=table('classes');
export const batches=table('batches');
export const submissions=table('submissions');
export const pages=table('pages');
export const alignments=table('alignments');
export const attempts=table('attempts');
export const traces=table('traces');
export const requests=table('requests');
export const feedback=table('feedback');
export const topics=table('topics');
export const memberships=table('memberships');
export const assignments=table('assignments');
export const mistakes=pgTable('mistakes',{id:text().primaryKey(),body:jsonb().$type<Entities['mistakes']>().notNull(),embedding:vector({dimensions:1536})},t=>[index('mistakes_embedding_idx').using('hnsw',t.embedding.op('vector_cosine_ops'))]);
export const tables={users,sessions,providers,templates,classes,batches,submissions,pages,alignments,attempts,traces,requests,feedback,topics,mistakes,memberships,assignments};
