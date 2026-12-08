/** Every shortcode in the gitmoji list (gitmoji.dev). */
const gitmoji = new Set([
    'art', 'zap', 'fire', 'bug', 'ambulance', 'sparkles', 'memo', 'rocket', 'lipstick', 'tada', 'white_check_mark',
    'lock', 'closed_lock_with_key', 'bookmark', 'rotating_light', 'construction', 'green_heart', 'arrow_down',
    'arrow_up', 'pushpin', 'construction_worker', 'chart_with_upwards_trend', 'recycle', 'heavy_plus_sign',
    'heavy_minus_sign', 'wrench', 'hammer', 'globe_with_meridians', 'pencil2', 'poop', 'rewind',
    'twisted_rightwards_arrows', 'package', 'alien', 'truck', 'page_facing_up', 'boom', 'bento', 'wheelchair',
    'bulb', 'beers', 'speech_balloon', 'card_file_box', 'loud_sound', 'mute', 'busts_in_silhouette',
    'children_crossing', 'building_construction', 'iphone', 'clown_face', 'egg', 'see_no_evil', 'camera_flash',
    'alembic', 'mag', 'label', 'seedling', 'triangular_flag_on_post', 'goal_net', 'dizzy', 'wastebasket',
    'passport_control', 'adhesive_bandage', 'monocle_face', 'coffin', 'test_tube', 'necktie', 'stethoscope',
    'bricks', 'technologist', 'money_with_wings', 'thread', 'safety_vest', 'airplane',
]);

const attribution = /^(co-authored-by|generated-by):|generated with \[?claude code|🤖/im;

/**
 * Checks a commit against the commit style: a gitmoji shortcode, one space,
 * then a capitalized sentence with no trailing period, and no attribution trailers.
 *
 * @return The problem, or null when the commit follows the style.
 */
export function commitStyleProblem(subject: string, body: string): string | null {
    const match = /^:([a-z0-9_]+): (.+)$/.exec(subject);

    if (match === null) {
        return 'the subject must be a gitmoji shortcode, one space, then a sentence';
    }

    const [, code = '', sentence = ''] = match;

    if (!gitmoji.has(code)) {
        return `:${code}: is not a gitmoji shortcode`;
    }

    if (!/^[A-Z]/.test(sentence)) {
        return 'the sentence after the shortcode must start with a capital letter';
    }

    if (sentence.endsWith('.')) {
        return 'the subject must not end with a period';
    }

    if (attribution.test(body)) {
        return 'the message carries an attribution trailer';
    }

    return null;
}
