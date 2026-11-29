/**
 * Publishes the article that lived in the frontend as hardcoded JSX, so the URL that has been
 * indexed since September is still served after the page starts reading the API.
 *
 * Idempotent: `ON CONFLICT (slug) DO NOTHING`, so running it twice changes nothing and never
 * overwrites edits made in the dashboard. Safe to run against any environment whose database
 * this process points at; it writes one row and deletes nothing.
 *
 * Run it with `npm run seed:blog` after `npm run migrate`, before the frontend deploys.
 */
import { Pool } from "pg";
import { config } from "@/config";

const SLUG = "why-instructors-should-embrace-hive";
const TITLE = "Why instructors should embrace Hive";
const EXCERPT =
	"Managing a learning space as a community is more effective than broadcasting lessons to an audience. Here is why, and how Hive makes it natural.";
const CATEGORY = "For Instructors";
const PUBLISHED_AT = "2026-09-01T09:00:00Z";

const CONTENT = `<p>Most online teaching is a one way street. You record a course, students watch
it, and if you are lucky they leave a review at the end. The instructor talks into the void, and
the student learns alone. Nothing is wrong with recording great lessons, but a recording cannot
answer a question at 2am. It cannot notice when a student is stuck for the third day in a row. It
cannot celebrate the small wins that keep people going.</p>
<p>When learning feels lonely, students quit. They do not quit because the content is bad. They
quit because nobody is there. A forum bolted onto the side of a course does not fix this, because
a forum is a feature, not a relationship.</p>
<h2>What a community changes</h2>
<p>A learning community gives students something a video never can: people like them. When a
student sees others asking the exact question they were too shy to ask, they relax. When they see
someone one week ahead sharing progress, they believe the path is real. When they help a beginner,
the material clicks for them in a way no rewatch ever did.</p>
<p>Students in communities resonate with each other. They form study groups. They share notes,
jobs, and encouragement. They start identifying as builders and designers, not just as people who
bought a course. That identity is the engine of completion.</p>
<blockquote><p>Students do not stay for content. They stay for each other. The instructor who
builds the room keeps the students.</p></blockquote>
<h2>What the instructor gains</h2>
<p>This is not charity. Community is the most reliable growth engine an instructor can own.
Retention improves because students have reasons to come back every day, not just when they find
time to watch a lesson. Reputation improves because your learners talk about you, answer questions
in your name, and recommend your academy to their friends.</p>
<p>You also learn what to teach next. When you see the same question appear twenty times, you have
your next course. When a student explains a concept better than you did, you have a new teaching
assistant and a better explanation. A broadcast never gives you this signal. A community hands it
to you every single day.</p>
<h2>How Hive brings it together</h2>
<p>Hive was built so the community is not an add on. Every course comes with a space where
students talk, share progress, and ask questions. Instructors earn through course sales and keep a
real ledger of their income, so the effort you pour into your community pays you back. Direct
messaging means a struggling student can reach you, and you can reach the whole group when it
matters.</p>
<p>You do not have to become a full time community manager. You show up, answer questions,
celebrate wins, and set the tone. The community carries the rest, and it carries your students
further than any single lesson ever could.</p>
<h2>Start small, start now</h2>
<p>You already have knowledge people need. Bring it to Hive, open the room, and let your students
meet each other. The instructors who thrive here are not the loudest. They are the ones who stayed
close to their people.</p>`;

const main = async () => {
	const pool = new Pool({ connectionString: config.db.uri });
	try {
		const result = await pool.query(
			`INSERT INTO blog_posts (slug, title, excerpt, content, category, status, published_at)
       VALUES ($1, $2, $3, $4, $5, 'published', $6)
       ON CONFLICT (slug) DO NOTHING
       RETURNING id`,
			[SLUG, TITLE, EXCERPT, CONTENT, CATEGORY, PUBLISHED_AT],
		);
		console.log(
			result.rowCount
				? `seeded ${SLUG} (id ${result.rows[0].id})`
				: `${SLUG} already exists, left untouched`,
		);
	} finally {
		await pool.end();
	}
};

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
