(function () {
  'use strict';

  function updateAccountLink() {
    var link = document.getElementById('homeAccountLink');
    if (!link || !window.auth) return;
    if (auth.isLoggedIn && auth.isLoggedIn()) {
      link.href = '/dashboard';
      link.textContent = 'Dashboard';
      link.setAttribute('aria-label', 'Open your dashboard');
    } else {
      link.href = '/login?returnTo=' + encodeURIComponent('/dashboard');
      link.textContent = 'Sign in';
      link.setAttribute('aria-label', 'Sign in to your account');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', updateAccountLink);
  } else {
    updateAccountLink();
  }
}());
