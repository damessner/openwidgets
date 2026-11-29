import { registerMessages, initLocale, applyI18n, mountLanguageToggle, t, getLocale } from './lib/i18n.js';
import { qs } from './lib/dom.js';
import { post, errorMessage } from './lib/api.js';

registerMessages({
  de: {
    'signup.title': 'Konto erstellen',
    'signup.subtitle': 'Lehrkräfte-Registrierung. Das Konto wird von der Administration freigeschaltet.',
    'signup.password_hint': 'Mindestens 10 Zeichen.',
    'signup.password_repeat': 'Passwort wiederholen',
    'signup.submit': 'Registrieren',
    'signup.back_to_login': 'Zurück zum Login',
    'signup.success': 'Registrierung eingereicht! Dein Konto wird von der Administration geprüft und freigeschaltet. Du kannst dich danach auf der Login-Seite anmelden.',
    'signup.password_mismatch': 'Die Passwörter stimmen nicht überein.',
    'signup.password_too_short': 'Das Passwort muss mindestens 10 Zeichen haben.',
  },
  en: {
    'signup.title': 'Create account',
    'signup.subtitle': 'Teacher sign-up. The account is unlocked by the administration.',
    'signup.password_hint': 'At least 10 characters.',
    'signup.password_repeat': 'Repeat password',
    'signup.submit': 'Sign up',
    'signup.back_to_login': 'Back to login',
    'signup.success': 'Sign-up submitted! Your account will be reviewed and unlocked by the administration. You can then sign in on the login page.',
    'signup.password_mismatch': 'The passwords do not match.',
    'signup.password_too_short': 'The password must be at least 10 characters long.',
  },
});

initLocale();

const form = qs('#signup-form');
const errorBox = qs('#signup-error');
const successBox = qs('#signup-success');
const submit = qs('#signup-submit');
mountLanguageToggle(qs('#lang-slot'));
applyI18n(document);

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  errorBox.hidden = true;
  successBox.hidden = true;
  const name = qs('#name').value.trim();
  const email = qs('#email').value.trim();
  const password = qs('#password').value;
  const password2 = qs('#password2').value;
  if (password !== password2) {
    showError(t('signup.password_mismatch'));
    return;
  }
  if (password.length < 10) {
    showError(t('signup.password_too_short'));
    return;
  }
  submit.disabled = true;
  try {
    await post('/api/auth/signup', { name, email, password, locale: getLocale() });
    form.hidden = true;
    successBox.textContent = t('signup.success');
    successBox.hidden = false;
  } catch (error) {
    showError(errorMessage(error));
  } finally {
    submit.disabled = false;
  }
});
