import type { Request, Response } from 'express';
import asyncHandler from 'express-async-handler';
import z from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import * as sqldb from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import {
  CourseInstanceSchema,
  CourseSchema,
  InstitutionSchema,
  type User,
} from '../lib/db-types.js';
import { features } from '../lib/features/index.js';
import { idsEqual } from '../lib/id.js';
import { insertAnonymousUser, selectOptionalUserById } from '../models/user.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

const CourseInstanceContextSchema = z.object({
  course_instance: CourseInstanceSchema,
  course: CourseSchema,
  institution: InstitutionSchema,
  has_anonymous_assessments: z.boolean(),
});

const AnonymousAssessmentSchema = z.object({
  id: IdSchema,
  allow_anonymous: z.boolean(),
  team_work: z.boolean(),
});

const AnonymousInstanceOwnerSchema = z.object({
  assessment_id: IdSchema,
  allow_anonymous: z.boolean(),
  team_work: z.boolean(),
  user_id: IdSchema.nullable(),
});

function buildAnonymousPlaceholderUser(institution_id: string): User {
  return {
    id: '0',
    uid: 'anonymous+pending@anonymous.prairielearn',
    name: 'Anonymous participant',
    email: null,
    uin: null,
    institution_id,
    is_anonymous: true,
    lti_context_id: null,
    lti_course_instance_id: null,
    lti_user_id: null,
    stripe_customer_id: null,
    terms_accepted_at: null,
  };
}

function applyAnonymousUserLocals(res: Response, user: User) {
  res.locals.authn_user = user;
  res.locals.user = user;
  res.locals.authn_is_administrator = false;
  res.locals.is_administrator = false;
  res.locals.is_institution_administrator = false;
  res.locals.authz_data = {
    authn_user: user,
    authn_mode: 'Public',
    authn_is_administrator: false,
    authn_course_role: 'None',
    authn_has_course_permission_preview: false,
    authn_has_course_permission_view: false,
    authn_has_course_permission_edit: false,
    authn_has_course_permission_own: false,
    authn_course_instance_role: 'None',
    authn_has_student_access: true,
    authn_has_student_access_with_enrollment: false,
    authn_has_course_instance_permission_view: false,
    authn_has_course_instance_permission_edit: false,
    user,
    mode: 'Public',
    is_administrator: false,
    is_institution_administrator: false,
    course_role: 'None',
    has_course_permission_preview: false,
    has_course_permission_view: false,
    has_course_permission_edit: false,
    has_course_permission_own: false,
    course_instance_role: 'None',
    has_student_access: true,
    has_student_access_with_enrollment: false,
    has_course_instance_permission_view: false,
    has_course_instance_permission_edit: false,
    user_with_requested_uid_has_instructor_access_to_course_instance: null,
    overrides: [],
  };
}

function getSessionAnonymousUserId(req: Request, assessmentId: string): string | null {
  const map = req.session.anonymous_assessment_users as Record<string, string> | undefined;
  const userId = map?.[assessmentId];
  return typeof userId === 'string' && /^\d+$/.test(userId) ? userId : null;
}

export async function ensureAnonymousSessionUser(
  req: Request,
  res: Response,
  assessmentId: string,
): Promise<User> {
  const existingUserId = getSessionAnonymousUserId(req, assessmentId);
  if (existingUserId != null) {
    const existingUser = await selectOptionalUserById(existingUserId);
    if (existingUser?.is_anonymous) {
      applyAnonymousUserLocals(res, existingUser);
      return existingUser;
    }
  }

  const user = await insertAnonymousUser({
    institution_id: res.locals.course.institution_id,
  });
  const existingMap = (req.session.anonymous_assessment_users ?? {}) as Record<string, string>;
  req.session.anonymous_assessment_users = {
    ...existingMap,
    [assessmentId]: user.id,
  };
  applyAnonymousUserLocals(res, user);
  return user;
}

export const authzAnonymousCourseInstance = asyncHandler(async (req, res, next) => {
  if (req.session.lockdown_browser) {
    throw new HttpStatusError(403, 'Access denied in exam mode.');
  }

  const context = await sqldb.queryOptionalRow(
    sql.select_course_instance_context,
    { course_instance_id: req.params.course_instance_id },
    CourseInstanceContextSchema,
  );
  if (context === null) {
    throw new HttpStatusError(404, 'Not Found');
  }

  res.locals.course_instance = context.course_instance;
  res.locals.course = context.course;
  res.locals.institution = context.institution;
  res.locals.authn_institution = context.institution;
  res.locals.authn_provider_name = 'anonymous';
  res.locals.access_as_administrator = false;
  res.locals.lockdown_browser = false;
  res.locals.side_nav_expanded = false;
  res.locals.course_has_course_instances = true;
  res.locals.is_anonymous_assessment = true;
  res.locals.has_anonymous_assessments = context.has_anonymous_assessments;
  res.locals.viewType = 'student';
  res.locals.navbarType = 'anonymous';
  res.locals.urlPrefix = `/pl/a/course_instance/${context.course_instance.id}`;
  res.locals.question_sharing_enabled = await features.enabledFromLocals(
    'question-sharing',
    res.locals,
  );
  next();
});

export const authzAnonymousCourseInstanceAssets = asyncHandler(async (req, res, next) => {
  if (!res.locals.has_anonymous_assessments) {
    throw new HttpStatusError(404, 'Not Found');
  }
  applyAnonymousUserLocals(res, buildAnonymousPlaceholderUser(res.locals.course.institution_id));
  next();
});

export const authzAnonymousAssessment = asyncHandler(async (req, res, next) => {
  const assessment = await sqldb.queryOptionalRow(
    sql.select_anonymous_assessment,
    {
      assessment_id: req.params.assessment_id,
      course_instance_id: res.locals.course_instance.id,
    },
    AnonymousAssessmentSchema,
  );
  if (assessment === null || !assessment.allow_anonymous || assessment.team_work) {
    throw new HttpStatusError(404, 'Not Found');
  }

  const sessionUserId = getSessionAnonymousUserId(req, assessment.id);
  const existingUser = sessionUserId != null ? await selectOptionalUserById(sessionUserId) : null;
  if (existingUser?.is_anonymous) {
    applyAnonymousUserLocals(res, existingUser);
  } else {
    applyAnonymousUserLocals(res, buildAnonymousPlaceholderUser(res.locals.course.institution_id));
  }

  next();
});

async function authorizeOwnedAnonymousInstance(
  req: Request,
  res: Response,
  row: z.infer<typeof AnonymousInstanceOwnerSchema> | null,
) {
  if (row === null || !row.allow_anonymous || row.team_work) {
    throw new HttpStatusError(404, 'Not Found');
  }

  const sessionUserId = getSessionAnonymousUserId(req, row.assessment_id);
  if (!sessionUserId || !row.user_id || !idsEqual(sessionUserId, row.user_id)) {
    throw new HttpStatusError(403, 'Access denied');
  }

  const user = await selectOptionalUserById(sessionUserId);
  if (!user?.is_anonymous) {
    throw new HttpStatusError(403, 'Access denied');
  }

  applyAnonymousUserLocals(res, user);
}

export const authzAnonymousAssessmentInstance = asyncHandler(async (req, res, next) => {
  const row = await sqldb.queryOptionalRow(
    sql.select_anonymous_assessment_by_instance,
    {
      assessment_instance_id: req.params.assessment_instance_id,
      course_instance_id: res.locals.course_instance.id,
    },
    AnonymousInstanceOwnerSchema,
  );
  await authorizeOwnedAnonymousInstance(req, res, row);
  next();
});

export const authzAnonymousInstanceQuestion = asyncHandler(async (req, res, next) => {
  const row = await sqldb.queryOptionalRow(
    sql.select_anonymous_assessment_by_instance_question,
    {
      instance_question_id: req.params.instance_question_id,
      course_instance_id: res.locals.course_instance.id,
    },
    AnonymousInstanceOwnerSchema,
  );
  await authorizeOwnedAnonymousInstance(req, res, row);
  next();
});
