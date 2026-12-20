import { BaseEntity, EntitySchema, Ref, Reference } from '@mikro-orm/core'

import { MikroIdentityMapper } from '../../../src'
import { MikroRepository } from '../../../src/mikro'

import { found, ILibrary, query, TOrm } from './library'

export class PostEntity extends BaseEntity {
  declare public id: number
  declare public title: string
}

export class VideoEntity extends BaseEntity {
  declare public id: number
  declare public title: string
}

export class CommentEntity extends BaseEntity {
  declare public id: number
  declare public body: string
  declare public commentable: PostEntity | VideoEntity | Ref<PostEntity> | Ref<VideoEntity>
}

export const PostSchema = new EntitySchema<PostEntity>({
  class: PostEntity,
  tableName: 'uow_posts',
  properties: {
    id: { type: 'integer', primary: true, autoincrement: true },
    title: { type: 'string' },
  },
})

export const VideoSchema = new EntitySchema<VideoEntity>({
  class: VideoEntity,
  tableName: 'uow_videos',
  properties: {
    id: { type: 'integer', primary: true, autoincrement: true },
    title: { type: 'string' },
  },
})

export const CommentSchema = new EntitySchema<CommentEntity>({
  class: CommentEntity,
  tableName: 'uow_comments',
  properties: {
    id: { type: 'integer', primary: true, autoincrement: true },
    body: { type: 'string' },
    commentable: { kind: 'm:1', entity: () => [PostEntity, VideoEntity] } as never,
  },
})

export const mediaEntities = [PostSchema, VideoSchema, CommentSchema]

export function commentRepository(library: ILibrary): MikroRepository<CommentEntity, CommentEntity, 'id'> {
  return new MikroRepository<CommentEntity, CommentEntity, 'id'>(
    library.scope,
    new MikroIdentityMapper<CommentEntity, CommentEntity>(CommentEntity),
    {
      entityClass: CommentEntity,
      conditionRegistry: library.conditionRegistry,
    }
  )
}

export async function seedMedia(orm: TOrm): Promise<void> {
  await query(orm, 'truncate uow_comments, uow_posts, uow_videos restart identity')
  await query(orm, "insert into uow_posts (title) values ('post 1')")
  await query(orm, "insert into uow_videos (title) values ('video 1')")
  await query(
    orm,
    "insert into uow_comments (body, commentable_type, commentable_id) values ('on post', 'uow_posts', 1), ('on video', 'uow_videos', 1)"
  )
}

export async function videoHeldThroughComment(comments: MikroRepository<CommentEntity, CommentEntity, 'id'>): Promise<VideoEntity> {
  const onVideo = await found(comments.findById(2))
  return Reference.unwrapReference(onVideo.commentable)
}

export async function commentLinks(orm: TOrm): Promise<string[]> {
  const rows = await query<{ id: number; commentable_type: string; commentable_id: number }>(
    orm,
    'select id, commentable_type, commentable_id from uow_comments order by id'
  )
  return rows.map((row) => `${row.id}:${row.commentable_type}/${row.commentable_id}`)
}
