define(['jquery'], function ($) {
  'use strict';
  /* @shared-card */
  return function MySteps() {
    const self = this;
    let mount = null,
      generation = 0;
    function service() {
      const url = new URL(self.get_settings().service_url);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
        throw Error('Проверьте HTTPS-адрес сервера в настройках MySteps');
      return url.href.replace(/\/$/, '');
    }
    function request(path, data) {
      return new Promise((resolve, reject) => {
        self
          .$authorizedAjax({
            url: service() + path,
            type: data ? 'POST' : 'GET',
            contentType: 'application/json',
            dataType: 'json',
            data: data ? JSON.stringify(data) : undefined,
          })
          .done(resolve)
          .fail((xhr) =>
            reject(
              Error(
                xhr.responseJSON?.message ||
                  'Нет ответа от сервера MySteps. Проверьте адрес и подключение.',
              ),
            ),
          );
      });
    }
    async function refresh() {
      const g = ++generation;
      const id = Number(window.AMOCRM?.data?.current_card?.id || window.APP?.data?.current_card?.id);
      if (!mount || !id) return;
      try {
        const data = await request('/api/card?lead=' + id);
        if (g !== generation || !mount?.isConnected) return;
        mount.replaceChildren();
        mount.dataset.theme = localStorage.getItem('mysteps-widget-theme') || 'dark';
        const header = el('div', undefined, 'ms-widget-head'),
          brand = el('div', undefined, 'ms-brand');
        const mark = el('img');
        mark.src = self.params.path + '/mark.svg';
        mark.alt = '';
        mark.width = 27;
        mark.height = 27;
        brand.append(mark, el('strong', 'MySteps'), el('span', 'BeQuick'));
        const theme = el('button', '◐', 'ms-icon');
        theme.type = 'button';
        theme.title = 'Сменить тему';
        theme.setAttribute('aria-label', theme.title);
        theme.onclick = () => {
          mount.dataset.theme = mount.dataset.theme === 'dark' ? 'light' : 'dark';
          localStorage.setItem('mysteps-widget-theme', mount.dataset.theme);
        };
        header.append(brand, theme);
        mount.append(header);
        if (data.mode === 'observe')
          mount.append(
            el('p', 'Режим наблюдения. Действия менеджера появятся после включения работы.', 'ms-notice'),
          );
        for (const start of data.starts || []) {
          const button = el('button', 'Начать · ' + start.name, 'ms-choice');
          const key = crypto.randomUUID();
          button.onclick = async () => {
            button.disabled = true;
            try {
              await request('/api/start?lead=' + id, { process: start.id, key });
              await refresh();
            } catch (e) {
              button.disabled = false;
              mount.append(el('p', e.message, 'ms-error'));
            }
          };
          mount.append(button);
        }
        if (!data.runs.length && !data.starts?.length) {
          mount.append(el('p', 'На этом этапе нет запущенного сценария MySteps.'));
          const reload = el('button', 'Обновить', 'ms-refresh');
          reload.onclick = refresh;
          mount.append(reload);
          return;
        }
        for (const run of data.runs) {
          const section = el('section');
          mount.append(section);
          paintRun(
            section,
            run,
            async (cmd) => {
              await request('/api/runs/' + run.id + '/answer', cmd);
              await refresh();
            },
            refresh,
          );
        }
      } catch (e) {
        if (g === generation && mount) mount.textContent = e.message;
      }
    }
    self.callbacks = {
      render: function () {
        if (self.system().area !== 'lcard') return true;
        self.render_template({
          body: '',
          caption: { class_name: 'mysteps-caption' },
          render: '<div class="mysteps-mount"></div>',
        });
        mount = document.querySelector('.mysteps-mount:last-of-type');
        if (!document.getElementById('mysteps-widget-css')) {
          const style = document.createElement('link');
          style.id = 'mysteps-widget-css';
          style.rel = 'stylesheet';
          style.href = self.params.path + '/style.css?v=1.0.0';
          document.head.append(style);
        }
        return true;
      },
      init: function () {
        if (mount) refresh();
        return true;
      },
      bind_actions: function () {
        return true;
      },
      settings: function () {
        return true;
      },
      onSave: function () {
        return true;
      },
      destroy: function () {
        generation++;
        mount = null;
        document.getElementById('mysteps-widget-css')?.remove();
        return true;
      },
    };
    return self;
  };
});
