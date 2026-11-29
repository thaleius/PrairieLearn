import * as cheerio from 'cheerio';
import { parse as csvParse } from 'csv-parse/sync';
import fetchCookie, { type CookieJar } from 'fetch-cookie';
import { afterAll, assert, beforeAll, describe, it } from 'vitest';
import { z } from 'zod';

import * as sqldb from '@prairielearn/postgres';

import { config } from '../lib/config.js';
import {
  AssessmentInstanceSchema,
  SubmissionSchema,
  UserSchema,
  VariantSchema,
} from '../lib/db-types.js';
import { assessmentFilenamePrefix } from '../lib/sanitize-name.js';
import { selectAssessmentSetById } from '../models/assessment-set.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import { selectCourseInstanceById } from '../models/course-instances.js';
import { selectCourseById } from '../models/course.js';
import { selectAssessmentInstancesForTable } from '../trpc/assessment/assessment-instances.js';

import { parseAssessmentInstanceId } from './helperClient.js';
import * as helperServer from './helperServer.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

const siteUrl = 'http://localhost:' + config.serverPort;

function createAnonymousCookieJar(): CookieJar {
  const jar = new fetchCookie.toughCookie.CookieJar();
  jar.setCookieSync('pl2_disable_auto_authn=1', siteUrl);
  return jar;
}

function createStudentCookieJar(): CookieJar {
  const jar = new fetchCookie.toughCookie.CookieJar();
  jar.setCookieSync('pl_test_user=test_student', siteUrl);
  return jar;
}

function createInstructorCookieJar(): CookieJar {
  const jar = new fetchCookie.toughCookie.CookieJar();
  jar.setCookieSync('pl_test_user=test_instructor', siteUrl);
  return jar;
}

describe('Anonymous assessment participation', { timeout: 60_000 }, function () {
  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  let hwAssessmentId: string;
  let examAssessmentId: string;
  let hwAnonymousUrl: string;
  let examAnonymousUrl: string;

  let firstAnonUserId: string;
  let firstHwInstanceId: string;
  let firstHwQuestionUrl: string;

  beforeAll(async () => {
    const hwAssessment = await selectAssessmentByTid({
      course_instance_id: '1',
      tid: 'hw1-automaticTestSuite',
    });
    const examAssessment = await selectAssessmentByTid({
      course_instance_id: '1',
      tid: 'exam7-modePublic',
    });
    hwAssessmentId = hwAssessment.id;
    examAssessmentId = examAssessment.id;
    hwAnonymousUrl = `${siteUrl}/pl/a/course_instance/1/assessment/${hwAssessmentId}`;
    examAnonymousUrl = `${siteUrl}/pl/a/course_instance/1/assessment/${examAssessmentId}`;
  });

  it('returns 404 when allow_anonymous is disabled', async () => {
    const jar = createAnonymousCookieJar();
    const res = await fetchCookie(fetch, jar)(hwAnonymousUrl);
    assert.equal(res.status, 404);
  });

  it('renders anonymous start page on GET without login or creating DB rows', async () => {
    await sqldb.execute(sql.enable_anonymous_on_assessment, {
      assessment_id: hwAssessmentId,
      allow_anonymous: true,
    });

    const jar = createAnonymousCookieJar();
    const res = await fetchCookie(fetch, jar)(hwAnonymousUrl);
    assert.equal(res.status, 200);
    assert.notInclude(res.url, '/pl/login');

    const html = await res.text();
    const $ = cheerio.load(html);
    assert.notInclude($('body').text().toLowerCase(), 'anonymous');
    assert.lengthOf($('a[href$="/gradebook"]'), 0);
    assert.lengthOf($('a[href$="/assessments"]'), 0);
    assert.lengthOf($('button#start-assessment'), 1);

    const anonUserCount = await sqldb.queryScalar(sql.count_anonymous_users, {}, z.number());
    assert.equal(anonUserCount, 0);
  });

  it('starts an anonymous Homework assessment, submits an answer, and finishes without tracking', async () => {
    const jar = createAnonymousCookieJar();
    const anonFetch = fetchCookie(fetch, jar);

    const startPageRes = await anonFetch(hwAnonymousUrl);
    assert.equal(startPageRes.status, 200);
    const $start = cheerio.load(await startPageRes.text());
    const startCsrf = $start('form#confirm-form input[name="__csrf_token"]').val();
    assert.isString(startCsrf);

    const createRes = await anonFetch(hwAnonymousUrl, {
      method: 'POST',
      body: new URLSearchParams({
        __action: 'new_instance',
        __csrf_token: startCsrf as string,
      }),
    });
    assert.equal(createRes.status, 200);
    assert.include(createRes.url, '/pl/a/course_instance/1/assessment_instance/');

    firstHwInstanceId = String(parseAssessmentInstanceId(createRes.url));
    const instanceHtml = await createRes.text();
    const $instance = cheerio.load(instanceHtml);

    // Finish button and confirmation modal must be available on anonymous Homework
    assert.lengthOf($instance('[data-bs-target="#confirmFinishModal"]'), 1);
    assert.lengthOf($instance('#confirmFinishModal'), 1);

    const anonUsers = await sqldb.queryRows(sql.select_anonymous_users, {}, UserSchema);
    assert.lengthOf(anonUsers, 1);
    firstAnonUserId = anonUsers[0].id;
    assert.isTrue(anonUsers[0].is_anonymous);
    assert.isNull(anonUsers[0].email);
    assert.isNull(anonUsers[0].uin);

    const ai = await sqldb.queryRow(
      sql.select_assessment_instance_by_id,
      { id: firstHwInstanceId },
      AssessmentInstanceSchema,
    );
    assert.equal(ai.user_id, firstAnonUserId);
    assert.isNull(ai.last_client_fingerprint_id);

    const iqId = await sqldb.queryScalar(
      sql.select_first_instance_question_for_instance,
      { assessment_instance_id: firstHwInstanceId },
      z.string(),
    );
    firstHwQuestionUrl = `${siteUrl}/pl/a/course_instance/1/instance_question/${iqId}/`;

    const questionRes = await anonFetch(firstHwQuestionUrl);
    assert.equal(questionRes.status, 200);
    const $question = cheerio.load(await questionRes.text());

    // Issue reporting UI must be hidden in anonymous mode
    assert.lengthOf($question('button:contains("Report an error")'), 0);

    const qCsrf = $question('form.question-form input[name="__csrf_token"]').val();
    const variantId = $question('form.question-form input[name="__variant_id"]').val();
    assert.isString(qCsrf);
    assert.isString(variantId);

    const variant = await sqldb.queryRow(
      sql.select_latest_variant_for_instance_question,
      { instance_question_id: iqId },
      VariantSchema,
    );
    assert.isNull(variant.client_fingerprint_id);

    // Issue reporting POST must be rejected in anonymous mode
    const reportRes = await anonFetch(firstHwQuestionUrl, {
      method: 'POST',
      body: new URLSearchParams({
        __action: 'report_issue',
        __csrf_token: qCsrf as string,
        __variant_id: variantId as string,
        description: 'test',
      }),
    });
    assert.equal(reportRes.status, 403);

    // Submit answer
    const submitRes = await anonFetch(firstHwQuestionUrl, {
      method: 'POST',
      body: new URLSearchParams({
        __action: 'grade',
        __csrf_token: qCsrf as string,
        __variant_id: variantId as string,
        c: String(variant.true_answer?.c ?? 0),
      }),
    });
    assert.equal(submitRes.status, 200);

    const submissions = await sqldb.queryRows(
      sql.select_submissions_by_assessment_instance,
      { assessment_instance_id: firstHwInstanceId },
      SubmissionSchema,
    );
    assert.lengthOf(submissions, 1);
    assert.isNull(submissions[0].client_fingerprint_id);
    assert.equal(submissions[0].score, 1);

    // Finish & submit the anonymous response
    const instanceReloadRes = await anonFetch(
      `${siteUrl}/pl/a/course_instance/1/assessment_instance/${firstHwInstanceId}`,
    );
    assert.equal(instanceReloadRes.status, 200);
    const $instanceReload = cheerio.load(await instanceReloadRes.text());
    const finishCsrf = $instanceReload('#confirmFinishModal input[name="__csrf_token"]').val();
    assert.isString(finishCsrf);

    const finishRes = await anonFetch(
      `${siteUrl}/pl/a/course_instance/1/assessment_instance/${firstHwInstanceId}`,
      {
        method: 'POST',
        body: new URLSearchParams({
          __action: 'finish',
          __csrf_token: finishCsrf as string,
        }),
      },
    );
    assert.equal(finishRes.status, 200);
    const $finished = cheerio.load(await finishRes.text());
    assert.lengthOf($finished('[data-testid="assessment-submitted-alert"]'), 1);

    const closedAi = await sqldb.queryRow(
      sql.select_assessment_instance_by_id,
      { id: firstHwInstanceId },
      AssessmentInstanceSchema,
    );
    assert.isFalse(closedAi.open);

    // Revisiting assessment URL in the same session redirects to the submitted instance
    const revisitRes = await anonFetch(hwAnonymousUrl);
    assert.equal(revisitRes.status, 200);
    assert.include(revisitRes.url, `/assessment_instance/${firstHwInstanceId}`);

    // Verify no fingerprint or page view rows exist for the anonymous user
    const fpCount = await sqldb.queryScalar(
      sql.count_client_fingerprints_for_user,
      { user_id: firstAnonUserId },
      z.number(),
    );
    const pvCount = await sqldb.queryScalar(
      sql.count_page_view_logs_for_user,
      { user_id: firstAnonUserId },
      z.number(),
    );
    assert.equal(fpCount, 0);
    assert.equal(pvCount, 0);
  });

  it('isolates anonymous sessions from each other', async () => {
    const otherJar = createAnonymousCookieJar();
    const otherFetch = fetchCookie(fetch, otherJar);

    const forbiddenInstanceRes = await otherFetch(
      `${siteUrl}/pl/a/course_instance/1/assessment_instance/${firstHwInstanceId}`,
    );
    assert.equal(forbiddenInstanceRes.status, 403);

    const forbiddenQuestionRes = await otherFetch(firstHwQuestionUrl);
    assert.equal(forbiddenQuestionRes.status, 403);

    // Second browser session starts its own separate anonymous participation
    const startRes = await otherFetch(hwAnonymousUrl);
    assert.equal(startRes.status, 200);
    const $start = cheerio.load(await startRes.text());
    const csrf = $start('form#confirm-form input[name="__csrf_token"]').val();
    const createRes = await otherFetch(hwAnonymousUrl, {
      method: 'POST',
      body: new URLSearchParams({
        __action: 'new_instance',
        __csrf_token: csrf as string,
      }),
    });
    assert.equal(createRes.status, 200);
    const secondInstanceId = String(parseAssessmentInstanceId(createRes.url));
    assert.notEqual(secondInstanceId, firstHwInstanceId);
  });

  it('allows a logged-in user to participate anonymously without affecting their session', async () => {
    const studentJar = createStudentCookieJar();
    const studentFetch = fetchCookie(fetch, studentJar);

    // Establish normal logged-in session
    const homeRes = await studentFetch(`${siteUrl}/pl`);
    assert.equal(homeRes.status, 200);

    const startRes = await studentFetch(hwAnonymousUrl);
    assert.equal(startRes.status, 200);
    const $start = cheerio.load(await startRes.text());
    const csrf = $start('form#confirm-form input[name="__csrf_token"]').val();
    const createRes = await studentFetch(hwAnonymousUrl, {
      method: 'POST',
      body: new URLSearchParams({
        __action: 'new_instance',
        __csrf_token: csrf as string,
      }),
    });
    assert.equal(createRes.status, 200);
    const anonInstanceId = String(parseAssessmentInstanceId(createRes.url));

    const ai = await sqldb.queryRow(
      sql.select_assessment_instance_by_id,
      { id: anonInstanceId },
      AssessmentInstanceSchema,
    );
    assert.isNotNull(ai.user_id);

    const anonUsers = await sqldb.queryRows(sql.select_anonymous_users, {}, UserSchema);
    assert.isTrue(anonUsers.some((u) => u.id === ai.user_id && u.is_anonymous));

    // Normal logged-in session still shows Student User
    const afterHomeRes = await studentFetch(`${siteUrl}/pl`);
    assert.equal(afterHomeRes.status, 200);
    const afterHomeHtml = await afterHomeRes.text();
    assert.include(afterHomeHtml, 'Student User');
  });

  it('supports anonymous Exam assessments without requiring honor code', async () => {
    await sqldb.execute(sql.enable_anonymous_on_assessment, {
      assessment_id: examAssessmentId,
      allow_anonymous: true,
    });

    const jar = createAnonymousCookieJar();
    const anonFetch = fetchCookie(fetch, jar);

    const startRes = await anonFetch(examAnonymousUrl);
    assert.equal(startRes.status, 200);
    const $start = cheerio.load(await startRes.text());
    assert.lengthOf($start('[data-testid="honor-code"]'), 0);
    assert.isUndefined($start('button#start-assessment').attr('disabled'));

    const csrf = $start('form#confirm-form input[name="__csrf_token"]').val();
    const createRes = await anonFetch(examAnonymousUrl, {
      method: 'POST',
      body: new URLSearchParams({
        __action: 'new_instance',
        __csrf_token: csrf as string,
      }),
    });
    assert.equal(createRes.status, 200);
    const examInstanceId = String(parseAssessmentInstanceId(createRes.url));

    const $instance = cheerio.load(await createRes.text());
    const finishCsrf = $instance('#confirmFinishModal input[name="__csrf_token"]').val();
    assert.isString(finishCsrf);

    const finishRes = await anonFetch(
      `${siteUrl}/pl/a/course_instance/1/assessment_instance/${examInstanceId}`,
      {
        method: 'POST',
        body: new URLSearchParams({
          __action: 'finish',
          __csrf_token: finishCsrf as string,
        }),
      },
    );
    assert.equal(finishRes.status, 200);
    const $finished = cheerio.load(await finishRes.text());
    assert.lengthOf($finished('[data-testid="assessment-submitted-alert"]'), 1);
  });

  it('excludes anonymous users from gradebook and labels them Anonymous in instances and CSV', async () => {
    const instructorJar = createInstructorCookieJar();
    const instructorFetch = fetchCookie(fetch, instructorJar);

    const gradebookRes = await instructorFetch(
      `${siteUrl}/pl/course_instance/1/instructor/instance_admin/gradebook/raw_data.json`,
    );
    assert.equal(gradebookRes.status, 200);
    const gradebookRows = (await gradebookRes.json()) as { uid: string }[];
    assert.isFalse(gradebookRows.some((row) => row.uid.startsWith('anonymous+')));

    const instanceRows = await selectAssessmentInstancesForTable({
      assessment_id: hwAssessmentId,
      timezone: 'America/Chicago',
    });
    const anonRows = instanceRows.filter((row) => row.user?.is_anonymous);
    assert.isAbove(anonRows.length, 0);
    for (const row of anonRows) {
      assert.equal(row.role, 'Anonymous');
    }

    const hwAssessment = await selectAssessmentByTid({
      course_instance_id: '1',
      tid: 'hw1-automaticTestSuite',
    });
    const assessmentSet = await selectAssessmentSetById(hwAssessment.assessment_set_id!);
    const courseInstance = await selectCourseInstanceById('1');
    const course = await selectCourseById(courseInstance.course_id);
    const prefix = assessmentFilenamePrefix(hwAssessment, assessmentSet, courseInstance, course);

    const csvRes = await instructorFetch(
      `${siteUrl}/pl/course_instance/1/instructor/assessment/${hwAssessmentId}/downloads/${prefix}instances.csv`,
    );
    assert.equal(csvRes.status, 200);
    const csvRows = csvParse(await csvRes.text(), { columns: true }) as Record<string, string>[];
    const csvAnonRows = csvRows.filter((row) => row.UID.startsWith('anonymous+'));
    assert.isAbove(csvAnonRows.length, 0);
    for (const row of csvAnonRows) {
      assert.equal(row.Role, 'Anonymous');
    }
  });
});
